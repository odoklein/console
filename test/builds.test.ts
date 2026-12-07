// New CRM versions over a real Postgres (PGlite) and the fake fleet: a new commit on the branch
// becomes a note, "Reconstruire et déployer" builds both images then starts a fleet rollout in the
// chosen order, images already in the registry are not rebuilt, a failed build alerts and resumes
// on retry without redoing what is done, one build at a time, and the web pages around it.

import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { createAgency, updateAgency } from '../src/agencies.ts';
import { createOperator } from '../src/auth.ts';
import { buildNote, defaultAgencyIds, failInterruptedBuilds, getBuild, runBuildOnce, startBuild, watchPass } from '../src/builds.ts';
import { createSealer } from '../src/crypto.ts';
import { createDb, type Sql } from '../src/db.ts';
import { createApp } from '../src/http/app.ts';
import { getJob } from '../src/jobs/queue.ts';
import { setLogLevel } from '../src/log.ts';
import { migrate } from '../src/migrate.ts';
import type { Platform } from '../src/platform.ts';
import { getRollout } from '../src/rollouts.ts';
import { makeFleet } from './fakes.ts';

const PORT = 54369;
const REPO = '127.0.0.1:5000/captainprospect-crm';
let db: PGlite;
let server: PGLiteSocketServer;
let sql: Sql;
let p: Platform;
let fleet: ReturnType<typeof makeFleet>;
const ids: Record<string, string> = {};

const sha = (c: string) => c.repeat(40).slice(0, 40);
const commit = (s: string, message: string) => ({ sha: s, message, author: 'Odo', date: '2026-12-07T23:19:44Z', url: `https://github.com/x/crm/commit/${s}` });

before(async () => {
  setLogLevel('error');
  db = await PGlite.create();
  server = new PGLiteSocketServer({ db, port: PORT, host: '127.0.0.1' });
  await server.start();
  sql = createDb(`postgres://postgres@127.0.0.1:${PORT}/postgres`, 1);
  await migrate(sql);
  fleet = makeFleet();
  p = {
    sql,
    infra: fleet.infra,
    sealer: createSealer('ab'.repeat(32)),
    settings: { imageRepo: REPO, crmBranch: 'main', crmWatchMinutes: 5, defaultTag: '0412f407' } as Platform['settings'],
  };
  // Named so the alphabetical order and the "demo first" rule disagree.
  for (const [slug, name] of [['pinglead', 'Pinglead'], ['demo', 'Agence Démo'], ['captainprospect', 'Captain Prospect']] as const) {
    const a = await createAgency(sql, { config: { slug, name, manager: { email: `m@${slug}.fr`, name: 'M' } }, primaryHost: `${slug}.crm-agence.fr`, imageTag: '0412f407', logos: [], createdBy: null });
    await updateAgency(sql, a.id, { status: 'active' });
    ids[slug] = a.id;
  }
});

beforeEach(async () => {
  // Each test starts with no build, no rollout and no job.
  await sql`DELETE FROM build_logs`;
  await sql`DELETE FROM builds`;
  await sql`DELETE FROM rollouts`;
  await sql`DELETE FROM job_logs`;
  await sql`DELETE FROM jobs`;
  await sql`DELETE FROM alerts`;
  await sql`DELETE FROM scheduler_marks WHERE name = 'crm-watch'`;
  fleet.builder.images.clear();
  fleet.builder.builds.length = 0;
  fleet.github.heads.clear();
  fleet.github.commits.clear();
  fleet.github.calls = 0;
});

after(async () => {
  await sql.end();
  await server.stop();
  await db.close();
});

test('a new commit on main becomes the note, with what changed since the fleet version; only the newest is offered', async () => {
  const a = sha('a');
  fleet.github.heads.set('main', commit(a, 'Clients: 4-tab drawer\n\nlonger body'));
  fleet.github.commits.set(`0412f407...${a}`, [commit(sha('1'), 'fix: one'), commit(a, 'Clients: 4-tab drawer')]);

  const t0 = new Date('2026-12-07T23:30:00Z');
  const b = await watchPass(p, t0);
  assert.ok(b);
  assert.equal(b.tag, 'aaaaaaaa', 'image tag = 8 first characters, as in the server registry');
  assert.equal(b.status, 'available');
  assert.equal(b.changesBase, '0412f407');
  assert.equal(b.changes.length, 2);

  assert.equal(await watchPass(p, new Date(t0.getTime() + 60_000)), null, 'same 5-minute slot: GitHub is not asked again');
  assert.equal(fleet.github.calls, 1);
  assert.equal(await watchPass(p, new Date(t0.getTime() + 6 * 60_000)), null, 'same head: nothing new');
  assert.equal(fleet.github.calls, 2);

  const note = await buildNote(p, t0);
  assert.equal(note?.kind, 'available');
  assert.equal(note.kind === 'available' && note.behind, 3);

  fleet.github.heads.set('main', commit(sha('b'), 'Next one'));
  const newer = await watchPass(p, new Date(t0.getTime() + 12 * 60_000));
  assert.equal(newer?.tag, 'bbbbbbbb');
  assert.equal((await getBuild(sql, b.id))!.status, 'superseded');
  assert.equal((await buildNote(p, t0))?.build.id, newer!.id);
});

test('no note once every agency already runs the newest commit (built and rolled out by hand)', async () => {
  fleet.github.heads.set('main', commit('0412f407'.padEnd(40, '0'), 'already deployed'));
  await watchPass(p, new Date(), { force: true });
  assert.equal(await buildNote(p, new Date()), null);
});

test('rebuild and roll out: both images built, verified, then a rollout in the chosen order', async () => {
  const s = sha('c');
  fleet.github.heads.set('main', commit(s, 'feat: new thing'));
  const b = (await watchPass(p, new Date(), { force: true }))!;

  const order = defaultAgencyIds(await sql`SELECT * FROM agencies ORDER BY name`.then((r) => r as never), b.tag);
  assert.deepEqual(order, [ids.demo, ids.captainprospect, ids.pinglead], 'demo first, then by name');

  const started = await startBuild(p, { buildId: b.id, agencyIds: order, createdBy: null });
  assert.ok('build' in started);
  assert.equal(started.build.status, 'queued');
  assert.deepEqual(started.build.steps.map((x) => x.id), ['image-check', 'image-migrate', 'image-runtime', 'image-verify', 'rollout']);
  assert.equal((await buildNote(p, new Date()))?.kind, 'building');

  assert.equal(await runBuildOnce(p), true);
  const done = (await getBuild(sql, b.id))!;
  assert.equal(done.status, 'succeeded', done.error ?? '');
  assert.deepEqual(
    fleet.builder.builds.map((x) => [x.ref, x.target ?? 'runtime', x.sha]),
    [
      [`${REPO}-migrate:cccccccc`, 'migrate', s],
      [`${REPO}:cccccccc`, 'runtime', s],
    ],
    'migrate image first (it is quick), then the runtime image, both from the exact commit',
  );
  assert.ok(done.steps.every((x) => x.result === 'done'), JSON.stringify(done.steps));
  assert.match(done.steps.find((x) => x.id === 'image-runtime')!.note!, /RUN npm ci|s$/, 'the running step shows the stage, then the duration');

  const logs = await sql<{ line: string }[]>`SELECT line FROM build_logs WHERE build_id = ${b.id} ORDER BY id`;
  assert.ok(logs.some((l) => /pushing 127\.0\.0\.1:5000\/captainprospect-crm:cccccccc done/.test(l.line)), 'build output goes to the log');

  // The rollout is an ordinary one: the first agency's upgrade job is queued with the new tag.
  const r = (await getRollout(p, done.rolloutId!))!;
  assert.equal(r.tag, 'cccccccc');
  assert.deepEqual(r.agencyIds, order);
  const job = (await getJob(sql, r.currentJobId!))!;
  assert.equal(job.agencyId, ids.demo);
  assert.equal(job.kind, 'upgrade');
  assert.deepEqual(job.params, { tag: 'cccccccc', rolloutId: r.id });
});

test('images already in the registry (built by hand on the server) are not rebuilt', async () => {
  fleet.github.heads.set('main', commit(sha('d'), 'built by hand'));
  const b = (await watchPass(p, new Date(), { force: true }))!;
  fleet.builder.images.add(`${REPO}-migrate:dddddddd`);
  fleet.builder.images.add(`${REPO}:dddddddd`);
  assert.ok('build' in (await startBuild(p, { buildId: b.id, agencyIds: [], createdBy: null })), 'build only');
  await runBuildOnce(p);
  const done = (await getBuild(sql, b.id))!;
  assert.equal(done.status, 'succeeded');
  assert.equal(fleet.builder.builds.length, 0);
  assert.deepEqual(done.steps.map((x) => x.result), ['done', 'skipped', 'skipped', 'done'], 'no rollout step for "Construire seulement"');
  assert.equal(done.rolloutId, null);
});

test('a failed build alerts, touches no agency, and a retry resumes without rebuilding the migrate image', async () => {
  fleet.github.heads.set('main', commit(sha('e'), 'broken build'));
  const b = (await watchPass(p, new Date(), { force: true }))!;
  fleet.builder.failTargets.add('runtime');
  await startBuild(p, { buildId: b.id, agencyIds: [ids.demo!], createdBy: null });
  await runBuildOnce(p);

  let row = (await getBuild(sql, b.id))!;
  assert.equal(row.status, 'failed');
  assert.match(row.error!, /npm run build/);
  assert.deepEqual(row.steps.map((x) => x.result), ['done', 'done', 'failed', 'todo', 'todo']);
  assert.equal((await sql`SELECT count(*)::int AS n FROM rollouts`)[0]!.n, 0, 'no agency touched');
  assert.equal((await sql`SELECT count(*)::int AS n FROM alerts WHERE key = 'build' AND resolved_at IS NULL`)[0]!.n, 1);
  assert.equal((await buildNote(p, new Date()))?.kind, 'failed');

  // Retry with the same agencies: the migrate step stays done, only the runtime image is built again.
  assert.ok('build' in (await startBuild(p, { buildId: b.id, agencyIds: [ids.demo!], createdBy: null })));
  await runBuildOnce(p);
  row = (await getBuild(sql, b.id))!;
  assert.equal(row.status, 'succeeded', row.error ?? '');
  assert.deepEqual(fleet.builder.builds.map((x) => x.target ?? 'runtime'), ['migrate', 'runtime', 'runtime']);
  assert.equal(row.steps.find((x) => x.id === 'image-migrate')!.result, 'done');
  assert.ok(row.rolloutId);
  assert.equal((await sql`SELECT count(*)::int AS n FROM alerts WHERE key = 'build' AND resolved_at IS NULL`)[0]!.n, 0, 'alert resolved');
});

test('one build at a time; no rollout over a running one; a restart fails the running build', async () => {
  fleet.github.heads.set('main', commit(sha('f'), 'first'));
  const one = (await watchPass(p, new Date(), { force: true }))!;
  fleet.github.heads.set('main', commit(sha('9'), 'second'));
  const two = (await watchPass(p, new Date(), { force: true }))!;

  assert.ok('build' in (await startBuild(p, { buildId: one.id, agencyIds: [], createdBy: null })));
  const refused = await startBuild(p, { buildId: two.id, agencyIds: [], createdBy: null });
  assert.ok('error' in refused && /une seule à la fois/.test(refused.error));

  // A restart in the middle of a build.
  await sql`UPDATE builds SET status = 'running', steps = jsonb_set(steps, '{1,result}', '"running"') WHERE id = ${one.id}`;
  assert.equal(await failInterruptedBuilds(sql), 1);
  const failed = (await getBuild(sql, one.id))!;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.steps[1]!.result, 'failed');
  assert.deepEqual(failed.steps.map((x) => x.id), ['image-check', 'image-migrate', 'image-runtime', 'image-verify'], 'step order kept');

  await sql`INSERT INTO rollouts (tag, agency_ids) VALUES ('older', ${[ids.demo!]}::uuid[])`;
  const busy = await startBuild(p, { buildId: two.id, agencyIds: [ids.demo!], createdBy: null });
  assert.ok('error' in busy && /mise à jour de la flotte vers older est en cours/.test(busy.error));
  assert.ok('build' in (await startBuild(p, { buildId: two.id, agencyIds: [], createdBy: null })), 'building only is still allowed');
});

test('web: the note on the fleet page, one click to rebuild and deploy, the live build page and its poll', async () => {
  const app = createApp({ p, secureCookies: false });
  let cookie = '';
  let csrf = '';
  const req = async (method: string, path: string, form?: Record<string, string | string[]>) => {
    const headers: Record<string, string> = { cookie };
    let body: string | undefined;
    if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      const u = new URLSearchParams();
      for (const [k, v] of Object.entries(form)) for (const x of ([] as string[]).concat(v)) u.append(k, x);
      body = u.toString();
    }
    const res = await app.request(path, { method, headers, body, redirect: 'manual' });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0]!;
    const text = await res.text();
    const m = /name="_csrf" value="([^"]+)"/.exec(text);
    if (m) csrf = m[1]!;
    return { status: res.status, location: res.headers.get('location'), text };
  };
  const { setupToken } = await createOperator(sql, 'versions@example.fr', 'Odo', 'owner');
  await req('POST', `/setup/${setupToken}`, { password: 'un mot de passe long', confirm: 'un mot de passe long' });

  fleet.github.heads.set('main', commit(sha('7'), 'Clients: 4-tab drawer, 6-tab mission workspace'));
  const b = (await watchPass(p, new Date(), { force: true }))!;

  let r = await req('GET', '/');
  assert.match(r.text, /Nouvelle version disponible : <code>77777777<\/code>/);
  assert.match(r.text, /Clients: 4-tab drawer/);
  assert.match(r.text, /3 agences à mettre à jour/);
  assert.match(r.text, /Agence Démo → Captain Prospect → Pinglead/, 'the one-click confirm says who, in which order');
  assert.match(r.text, /class="badge badge-info"/, 'dot on the Versions menu');

  r = await req('GET', '/versions');
  assert.equal(r.status, 200);
  assert.match(r.text, /<code>77777777<\/code>/);

  // One click from the fleet page: the hidden fields carry the default order.
  r = await req('POST', `/versions/${b.id}/build`, { _csrf: csrf, mode: 'deploy', agency: [ids.demo!, ids.captainprospect!, ids.pinglead!] });
  assert.equal(r.location, `/versions/${b.id}`);
  r = await req('GET', `/versions/${b.id}`);
  assert.match(r.text, /id="build-checklist"/);
  assert.match(r.text, /Image de l’application construite/);
  assert.doesNotMatch(r.text, /id="build-form"/, 'no second start while it runs');
  assert.match((await req('GET', '/')).text, /Construction de la version <code>77777777<\/code> en cours/);

  await runBuildOnce(p);
  const poll = (await (await app.request(`/versions/${b.id}/poll?after=0`, { headers: { cookie } })).json()) as {
    status: string;
    steps: { result: string }[];
    logs: unknown[];
    rollout: { status: { key: string }; items: { name: string; state: { key: string } }[] };
  };
  assert.equal(poll.status, 'succeeded');
  assert.ok(poll.logs.length > 0);
  assert.equal(poll.rollout.status.key, 'running');
  assert.deepEqual(poll.rollout.items.map((i) => [i.name, i.state.key]), [['Agence Démo', 'queued'], ['Captain Prospect', 'todo'], ['Pinglead', 'todo']]);

  r = await req('GET', `/versions/${b.id}`);
  assert.match(r.text, /Déploiement aux agences/);
  assert.match(r.text, /détail et journal/);

  // Nothing ticked with "deploy": explained, nothing queued.
  fleet.github.heads.set('main', commit(sha('8'), 'another'));
  const c2 = (await watchPass(p, new Date(), { force: true }))!;
  r = await req('POST', `/versions/${c2.id}/build`, { _csrf: csrf, mode: 'deploy' });
  assert.equal(r.status, 400);
  assert.match(r.text, /Cochez au moins une agence/);

  r = await req('POST', `/versions/${c2.id}/dismiss`, { _csrf: csrf });
  assert.equal((await getBuild(sql, c2.id))!.status, 'dismissed');

  // A Lecture account sees the pages but no button, and cannot start one.
  const viewer = await createOperator(sql, 'lecture@example.fr', 'Lecteur', 'viewer');
  cookie = '';
  await req('POST', `/setup/${viewer.setupToken}`, { password: 'un mot de passe long', confirm: 'un mot de passe long' });
  r = await req('GET', `/versions/${c2.id}`);
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.text, /Reconstruire et déployer/);
  r = await req('POST', `/versions/${c2.id}/build`, { _csrf: csrf, mode: 'build' });
  assert.equal(r.status, 403);
});
