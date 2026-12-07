// New CRM versions, from a commit on the branch to every agency running it.
//
//   1. watchPass (scheduler, every CRM_WATCH_MINUTES): a new head of CRM_BRANCH becomes an
//      "available" build, with the commits since the version the agencies run. The fleet page and
//      the Versions page show it as "Nouvelle version disponible".
//   2. An operator clicks "Reconstruire et déployer": startBuild queues it with the agencies to
//      upgrade, in order. One build at a time (unique index).
//   3. The build runner (worker loop) checks the registry, builds the migrate then the runtime image
//      with the capped buildx builder (CRM docs/PROVISION_AGENCY.md §8b), checks both can be pulled,
//      then starts an ordinary fleet rollout (src/rollouts.ts): one agency at a time, backup,
//      migrations, deploy, health, automatic rollback, stop at the first failure.
//
// Each step is recorded as it goes (same shape as a job's checklist) and the build output goes to
// build_logs, so the build page shows progress live. A retry skips the steps already done.

import { listAgencies, type Agency } from './agencies.ts';
import { openAlert, resolveAlert } from './alerts.ts';
import type { Sql } from './db.ts';
import type { GitCommit } from './infra/types.ts';
import { JobError } from './jobs/ops.ts';
import type { JobStep, StepResult } from './jobs/queue.ts';
import { errorFields, log } from './log.ts';
import type { Platform } from './platform.ts';
import { getRollout, rolloutItems, startRollout, type Rollout, type RolloutItem } from './rollouts.ts';

export type BuildStatus = 'available' | 'superseded' | 'dismissed' | 'queued' | 'running' | 'succeeded' | 'failed';

export type Build = {
  id: string;
  sha: string;
  tag: string;
  branch: string;
  message: string;
  author: string;
  committedAt: Date | null;
  url: string | null;
  changes: GitCommit[];
  changesBase: string | null;
  status: BuildStatus;
  steps: JobStep[];
  agencyIds: string[];
  rolloutId: string | null;
  error: string | null;
  attempts: number;
  createdBy: string | null;
  detectedAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
};

const LIVE = new Set(['active', 'suspended']);
const SHA = /^[0-9a-f]{40}$/;
/** Lines kept per build in build_logs; past it only stage headers and errors are kept. */
const MAX_LOG_LINES = 20_000;

/** The image tag of a commit: its first 8 characters, like the builds already in the server registry. */
export const tagOf = (sha: string) => sha.slice(0, 8);

export function imageRefs(p: Platform, tag: string) {
  return { migrate: `${p.settings.imageRepo}-migrate:${tag}`, runtime: `${p.settings.imageRepo}:${tag}` };
}

export function buildSteps(rollout: boolean): JobStep[] {
  const s: [string, string][] = [
    ['image-check', 'Images déjà dans le registre ?'],
    ['image-migrate', 'Image de migration construite (≈ 1 min)'],
    ['image-runtime', 'Image de l’application construite (≈ 15 min)'],
    ['image-verify', 'Images vérifiées dans le registre'],
  ];
  if (rollout) s.push(['rollout', 'Déploiement aux agences lancé']);
  return s.map(([id, label]) => ({ id, label, result: 'todo' as const }));
}

export async function getBuild(sql: Sql, id: string): Promise<Build | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [b] = await sql<Build[]>`SELECT * FROM builds WHERE id = ${id}`;
  return b ?? null;
}

export async function listBuilds(sql: Sql, limit = 30): Promise<Build[]> {
  return sql<Build[]>`SELECT * FROM builds ORDER BY detected_at DESC LIMIT ${limit}`;
}

export async function activeBuild(sql: Sql): Promise<Build | null> {
  const [b] = await sql<Build[]>`SELECT * FROM builds WHERE status IN ('queued', 'running') LIMIT 1`;
  return b ?? null;
}

export async function buildLogs(sql: Sql, id: string, afterId = 0, limit = 500): Promise<{ id: string; at: Date; line: string }[]> {
  return sql`SELECT id, at, line FROM build_logs WHERE build_id = ${id} AND id > ${afterId} ORDER BY id LIMIT ${limit}`;
}

/** The last lines of a build's log, for the first render of its page (a full log can be 10 000 lines). */
export async function buildLogTail(sql: Sql, id: string, limit = 400): Promise<{ id: string; at: Date; line: string }[]> {
  const rows = await sql<{ id: string; at: Date; line: string }[]>`SELECT id, at, line FROM build_logs WHERE build_id = ${id} ORDER BY id DESC LIMIT ${limit}`;
  return rows.reverse();
}

/** The version most live agencies run: the base of "what changed". */
export async function fleetVersion(p: Platform): Promise<string | null> {
  const tags = (await listAgencies(p.sql)).filter((a) => LIVE.has(a.status) && a.imageTag).map((a) => a.imageTag!);
  const count = new Map<string, number>();
  for (const t of tags) count.set(t, (count.get(t) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/**
 * Who a one-click "Reconstruire et déployer" upgrades, in order: the live agencies not on this version
 * yet, a demo/test agency first (if it fails, nothing else is touched), then by name.
 */
export function defaultAgencyIds(agencies: Agency[], tag: string): string[] {
  const canary = (a: Agency) => (/demo|test|staging/i.test(a.slug) ? 0 : 1);
  return agencies
    .filter((a) => LIVE.has(a.status) && a.imageTag !== tag)
    .sort((a, b) => canary(a) - canary(b) || a.name.localeCompare(b.name, 'fr'))
    .map((a) => a.id);
}

// ---------- 1. watch the branch ----------

/**
 * Looks at the branch head; a commit never seen becomes an "available" build (older available ones
 * are superseded: only the newest is offered). Returns the new build, if any. `force` ignores the interval.
 */
export async function watchPass(p: Platform, now: Date, opts: { force?: boolean } = {}): Promise<Build | null> {
  const every = p.settings.crmWatchMinutes ?? 0;
  const branch = p.settings.crmBranch ?? 'main';
  if (!p.infra.github || (!opts.force && every <= 0)) return null;
  if (!opts.force) {
    const slot = String(Math.floor(now.getTime() / (every * 60_000)));
    const rows = await p.sql`
      INSERT INTO scheduler_marks (name, value) VALUES ('crm-watch', ${slot})
      ON CONFLICT (name) DO UPDATE SET value = excluded.value, at = now() WHERE scheduler_marks.value <> excluded.value
      RETURNING name`;
    if (!rows.length) return null;
  }
  const head = await p.infra.github.head(branch);
  if (!SHA.test(head.sha)) throw new Error(`GitHub : commit inattendu « ${head.sha} »`);
  const [known] = await p.sql<{ id: string }[]>`SELECT id FROM builds WHERE sha = ${head.sha}`;
  if (known) return null;

  const base = await fleetVersion(p);
  let changes: GitCommit[] = [];
  if (base && !head.sha.startsWith(base)) {
    // Not fatal: the note still shows the head commit.
    changes = await p.infra.github.compare(base, head.sha).catch((err) => (log.warn('builds.compare_failed', { base, ...errorFields(err) }), []));
  }
  const [b] = await p.sql<Build[]>`
    INSERT INTO builds (sha, tag, branch, message, author, committed_at, url, changes, changes_base)
    VALUES (${head.sha}, ${tagOf(head.sha)}, ${branch}, ${head.message.slice(0, 4000)}, ${head.author.slice(0, 200)},
            ${head.date ? new Date(head.date) : null}, ${head.url || null}, ${p.sql.json(changes.slice(-200) as never)}, ${base})
    ON CONFLICT (sha) DO NOTHING RETURNING *`;
  if (!b) return null;
  await p.sql`UPDATE builds SET status = 'superseded' WHERE status = 'available' AND id <> ${b.id}`;
  log.info('builds.new_commit', { branch, tag: b.tag, changes: changes.length });
  return b;
}

// ---------- 2. start ----------

/** Queues the build (and the rollout that follows it), or says why not. */
export async function startBuild(
  p: Platform,
  input: { buildId: string; agencyIds: string[]; createdBy: string | null },
): Promise<{ build: Build } | { error: string }> {
  const b = await getBuild(p.sql, input.buildId);
  if (!b) return { error: 'Version introuvable.' };
  if (b.status === 'queued' || b.status === 'running') return { error: 'Cette version est déjà en cours de construction.' };
  const other = await activeBuild(p.sql);
  if (other) return { error: `Une autre construction est en cours (${other.tag}) : attendez la fin, une seule à la fois.` };
  if (input.agencyIds.length) {
    const [r] = await p.sql<{ tag: string }[]>`SELECT tag FROM rollouts WHERE status = 'running' LIMIT 1`;
    if (r) return { error: `Une mise à jour de la flotte vers ${r.tag} est en cours : attendez la fin ou arrêtez-la avant d’en lancer une autre.` };
  }
  // A retry keeps the steps already done (the images are not rebuilt); a new start draws them again.
  const retry = b.status === 'failed' && sameIds(b.agencyIds, input.agencyIds);
  const steps = retry ? b.steps : buildSteps(input.agencyIds.length > 0);
  try {
    const [row] = await p.sql<Build[]>`
      UPDATE builds SET status = 'queued', agency_ids = ${input.agencyIds}::uuid[], steps = ${p.sql.json(steps as never)},
        error = NULL, rollout_id = NULL, created_by = ${input.createdBy}, finished_at = NULL
      WHERE id = ${b.id} AND status NOT IN ('queued', 'running') RETURNING *`;
    if (!row) return { error: 'Cette version est déjà en cours de construction.' };
    return { build: row };
  } catch {
    return { error: 'Une autre construction vient d’être lancée : une seule à la fois.' };
  }
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The newest commit is not wanted: its note goes away until a newer one arrives. */
export async function dismissBuild(sql: Sql, id: string): Promise<boolean> {
  return (await sql`UPDATE builds SET status = 'dismissed' WHERE id = ${id} AND status IN ('available', 'failed') RETURNING id`).length > 0;
}

/** At boot: a build left "running" by a restart is failed (its docker client died with the container). */
export async function failInterruptedBuilds(sql: Sql): Promise<number> {
  const rows = await sql`
    UPDATE builds SET status = 'failed', finished_at = now(),
      error = 'Interrompue par un redémarrage de la Console. Relancez : les images déjà construites ne sont pas refaites.',
      steps = (SELECT coalesce(jsonb_agg(CASE WHEN s->>'result' = 'running' THEN s || '{"result":"failed","note":"interrompue"}'::jsonb ELSE s END ORDER BY n), '[]'::jsonb)
               FROM jsonb_array_elements(steps) WITH ORDINALITY AS e(s, n))
    WHERE status = 'running' RETURNING id`;
  return rows.length;
}

// ---------- 3. run ----------

export async function claimBuild(sql: Sql): Promise<Build | null> {
  const [b] = await sql<Build[]>`
    UPDATE builds SET status = 'running', started_at = now(), attempts = attempts + 1
    WHERE id = (SELECT id FROM builds WHERE status = 'queued' ORDER BY detected_at LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING *`;
  return b ?? null;
}

/** Claims and runs the queued build, if any. Returns false when there was none. */
export async function runBuildOnce(p: Platform): Promise<boolean> {
  const b = await claimBuild(p.sql);
  if (!b) return false;
  log.info('build.start', { tag: b.tag, attempt: b.attempts });
  const status = await runBuild(p, b);
  log.info('build.end', { tag: b.tag, status });
  return true;
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
}

/** Runs one claimed build to the end. Never throws: the outcome is written to the build row. */
export async function runBuild(p: Platform, b: Build): Promise<'succeeded' | 'failed'> {
  const steps: JobStep[] = (b.steps.length ? b.steps : buildSteps(b.agencyIds.length > 0)).map((s) =>
    s.result === 'running' || s.result === 'failed' ? { ...s, result: 'todo' as const, note: undefined } : s,
  );
  let chain: Promise<unknown> = Promise.resolve();
  let lines = 0;
  const log_ = (line: string) => {
    lines++;
    if (lines > MAX_LOG_LINES && !/^#\d+ \[|error|erreur/i.test(line)) return;
    if (lines === MAX_LOG_LINES + 1) line = `… journal trop long : seules les étapes et les erreurs sont gardées désormais\n${line}`;
    chain = chain.then(() => p.sql`INSERT INTO build_logs (build_id, line) VALUES (${b.id}, ${line.slice(0, 4000)})`).catch(() => undefined);
  };
  const save = () => p.sql`UPDATE builds SET steps = ${p.sql.json(steps as never)} WHERE id = ${b.id}`;
  const setStep = async (id: string, result: StepResult, note?: string) => {
    const i = steps.findIndex((s) => s.id === id);
    if (i < 0) return;
    const keepNote = result === 'running' ? undefined : steps[i]!.note;
    steps[i] = { ...steps[i]!, result, note: note === undefined ? keepNote : note.slice(0, 2000), at: p.infra.now().toISOString() };
    await save();
  };
  const isDone = (id: string) => steps.find((s) => s.id === id)?.result === 'done' || steps.find((s) => s.id === id)?.result === 'skipped';
  const step = async <T>(id: string, fn: () => Promise<T>, note?: (v: T) => string | undefined): Promise<T> => {
    await setStep(id, 'running');
    const t0 = Date.now();
    try {
      const v = await fn();
      await setStep(id, 'done', note?.(v) ?? duration(Date.now() - t0));
      return v;
    } catch (err) {
      await setStep(id, 'failed', err instanceof Error ? err.message : String(err));
      throw err;
    }
  };

  /** Build output: every line to the log; the step's note follows the current stage ("[build 5/9] RUN npm run build"). */
  const follow = (id: string) => {
    let last = 0;
    return (line: string) => {
      log_(line);
      const m = /^#\d+ \[([^\]]+)\] (.+)$/.exec(line);
      const now = Date.now();
      if (m && now - last > 3000) {
        last = now;
        const i = steps.findIndex((s) => s.id === id);
        if (i >= 0) {
          steps[i] = { ...steps[i]!, note: `${m[1]} · ${m[2]}`.slice(0, 200) };
          void save().catch(() => undefined);
        }
      }
    };
  };

  await save();
  const refs = imageRefs(p, b.tag);
  let status: 'succeeded' | 'failed' = 'succeeded';
  let error: string | null = null;
  let rolloutId: string | null = null;
  try {
    const builder = p.infra.builder;
    if (!builder) throw new JobError('Les constructions ne sont pas disponibles sur cette Console (pas de builder configuré).');
    log_(`version ${b.tag} (${b.sha}) de ${b.branch} · images ${refs.migrate} et ${refs.runtime}`);

    // A manual build on the server (or an earlier run) may already have pushed one or both images.
    // Checked on every attempt: it is quick, and a retry must not rebuild what is already there.
    const have = await step('image-check', async () => ({ migrate: await builder.has(refs.migrate), runtime: await builder.has(refs.runtime) }), (h) =>
      h.migrate && h.runtime ? 'les deux images existent déjà : pas de construction' : h.migrate ? 'image de migration déjà là' : h.runtime ? 'image de l’application déjà là' : 'aucune : construction complète',
    );
    for (const [id, target, ref, exists] of [
      ['image-migrate', 'migrate', refs.migrate, have.migrate],
      ['image-runtime', undefined, refs.runtime, have.runtime],
    ] as const) {
      if (isDone(id)) continue;
      if (exists) {
        await setStep(id, 'skipped', 'déjà dans le registre');
        continue;
      }
      await step(id, () => builder.build({ sha: b.sha, tag: b.tag, ref, target }, follow(id)));
      await chain;
    }
    await step('image-verify', async () => {
      for (const ref of [refs.migrate, refs.runtime]) if (!(await builder.has(ref))) throw new JobError(`${ref} introuvable dans le registre après la construction.`);
    }, () => `${b.tag} prête pour les agences`);

    if (steps.some((s) => s.id === 'rollout') && !isDone('rollout')) {
      await step('rollout', async () => {
        const live = new Set((await listAgencies(p.sql)).filter((a) => LIVE.has(a.status)).map((a) => a.id));
        const ids = b.agencyIds.filter((id) => live.has(id));
        if (!ids.length) return 'aucune agence en service à mettre à jour';
        const started = await startRollout(p, { tag: b.tag, agencyIds: ids, createdBy: b.createdBy });
        if ('error' in started) throw new JobError(started.error);
        rolloutId = started.rollout.id;
        await p.sql`UPDATE builds SET rollout_id = ${rolloutId} WHERE id = ${b.id}`;
        return `${ids.length} agence(s), une à la fois`;
      }, (n) => n);
    }
  } catch (err) {
    status = 'failed';
    error = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
    log_(`ÉCHEC : ${error}`);
  }
  await chain;
  await p.sql`
    UPDATE builds SET status = ${status}, error = ${error}, finished_at = now(), steps = ${p.sql.json(steps as never)}
    WHERE id = ${b.id}`;
  if (status === 'failed') {
    await openAlert(p.sql, p.infra.notify, { agencyId: null, kind: 'job', key: 'build', message: `Construction de la version ${b.tag} en échec : ${error}` });
  } else {
    await resolveAlert(p.sql, p.infra.notify, { agencyId: null, key: 'build', message: `Version ${b.tag} construite` });
  }
  return status;
}

// ---------- what the pages show ----------

export type BuildNote =
  | { kind: 'available'; build: Build; behind: number }
  | { kind: 'building'; build: Build }
  | { kind: 'failed'; build: Build };

/** The note at the top of the fleet page: a build in progress, the newest commit not deployed yet, or a recent failure. */
export async function buildNote(p: Platform, now: Date): Promise<BuildNote | null> {
  const active = await activeBuild(p.sql);
  if (active) return { kind: 'building', build: active };
  const [failed] = await p.sql<Build[]>`
    SELECT * FROM builds WHERE status = 'failed' AND finished_at > ${new Date(now.getTime() - 86_400_000)} ORDER BY finished_at DESC LIMIT 1`;
  const [avail] = await p.sql<Build[]>`SELECT * FROM builds WHERE status = 'available' ORDER BY detected_at DESC LIMIT 1`;
  if (failed && (!avail || failed.detectedAt >= avail.detectedAt)) return { kind: 'failed', build: failed };
  if (!avail) return null;
  // Agencies already on it (built and rolled out by hand) need no note.
  const live = (await listAgencies(p.sql)).filter((a) => LIVE.has(a.status));
  const behind = live.filter((a) => a.imageTag !== avail.tag).length;
  if (live.length && !behind) return null;
  return { kind: 'available', build: avail, behind };
}

export type BuildRollout = { rollout: Rollout; items: (RolloutItem & { steps: JobStep[] })[] };

/** The rollout a build started, with each agency's upgrade steps. */
export async function buildRollout(p: Platform, b: Build): Promise<BuildRollout | null> {
  if (!b.rolloutId) return null;
  const r = await getRollout(p, b.rolloutId);
  if (!r) return null;
  const items = await rolloutItems(p, r);
  const jobIds = items.map((i) => i.jobId).filter((x): x is string => !!x);
  const jobs = jobIds.length ? await p.sql<{ id: string; steps: JobStep[] }[]>`SELECT id, steps FROM jobs WHERE id = ANY(${jobIds}::uuid[])` : [];
  const steps = new Map(jobs.map((j) => [j.id, j.steps]));
  return { rollout: r, items: items.map((i) => ({ ...i, steps: (i.jobId && steps.get(i.jobId)) || [] })) };
}
