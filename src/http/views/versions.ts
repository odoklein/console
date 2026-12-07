// New CRM versions: the note on the fleet page, the Versions list, and one build's page (the build
// steps live, its log, then each agency's upgrade as the rollout goes). Data: src/builds.ts.

import { html } from 'hono/html';
import type { Agency } from '../../agencies.ts';
import type { Build, BuildNote, BuildRollout, BuildStatus } from '../../builds.ts';
import type { JobStep } from '../../jobs/queue.ts';
import { can } from '../../roles.ts';
import type { Rollout, RolloutItem } from '../../rollouts.ts';
import { JOB_STATUS, STEP_HINTS, STEP_ICON, ago, dateTime, pill } from './format.ts';
import { csrfField, jsonScript, page, type Chrome, type Html } from './layout.ts';

export const BUILD_STATUS: Record<BuildStatus, { label: string; tone: string }> = {
  available: { label: 'Disponible', tone: 'info' },
  superseded: { label: 'Remplacée par une plus récente', tone: 'muted' },
  dismissed: { label: 'Ignorée', tone: 'muted' },
  queued: { label: 'En attente', tone: 'info' },
  running: { label: 'Construction en cours', tone: 'info' },
  succeeded: { label: 'Construite', tone: 'ok' },
  failed: { label: 'Échec', tone: 'danger' },
};

export const ROLLOUT_STATUS: Record<Rollout['status'], { label: string; tone: string }> = {
  running: { label: 'Déploiement en cours', tone: 'info' },
  succeeded: { label: 'Toutes les agences à jour', tone: 'ok' },
  failed: { label: 'Arrêté sur un échec', tone: 'danger' },
  stopped: { label: 'Arrêté', tone: 'muted' },
};

export const ITEM_STATE: Record<RolloutItem['state'], { label: string; tone: string }> = {
  ...JOB_STATUS,
  todo: { label: 'À venir', tone: 'muted' },
  skipped: { label: 'Ignorée (hors service)', tone: 'muted' },
};

/** First line of a commit message. */
export const subject = (message: string) => message.split('\n')[0]!.trim();

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function stepList(steps: JobStep[], id?: string, compact = false): Html {
  return html`<ol class="checklist${compact ? ' checklist-compact' : ''}" ${id ? html`id="${id}"` : ''}>
    ${steps.map(
      (s) => html`<li class="step step-${s.result}" data-id="${s.id}">
        <span class="step-icon" aria-hidden="true">${STEP_ICON[s.result]}</span>
        <div class="step-body"><span class="step-label">${s.label}</span>
          ${s.note ? html`<pre class="step-note">${s.note}</pre>` : ''}
          ${s.result === 'failed' && STEP_HINTS[s.id] ? html`<p class="step-hint">${STEP_HINTS[s.id]}</p>` : ''}</div></li>`,
    )}
  </ol>`;
}

/** The current step of a build, for one-line summaries. */
function currentStep(b: Build): string {
  const s = b.steps.find((x) => x.result === 'running') ?? b.steps.find((x) => x.result === 'failed') ?? b.steps.find((x) => x.result === 'todo');
  return s ? s.label : 'en attente du builder';
}

// ---------- fleet page note ----------

/** "Nouvelle version disponible" (or the build in progress, or a failure) at the top of the fleet page. */
export function buildBanner(note: BuildNote, chrome: Chrome, now: Date, oneClick: { agencyIds: string[]; names: string[] }): Html {
  const b = note.build;
  const canRun = can(chrome.role, 'release.manage') && can(chrome.role, 'agency.upgrade');
  if (note.kind === 'building') {
    return html`<section class="notice notice-info version-note" aria-label="Nouvelle version">
      <div class="version-note-text"><div><strong>Construction de la version <code>${b.tag}</code> en cours</strong> · ${currentStep(b)}</div>
        <div class="small">${subject(b.message)}</div></div>
      <a class="btn btn-small" href="/versions/${b.id}">Suivre la progression</a>
    </section>`;
  }
  if (note.kind === 'failed') {
    return html`<section class="notice notice-danger version-note" aria-label="Nouvelle version">
      <div class="version-note-text"><div><strong>La construction de <code>${b.tag}</code> a échoué</strong> · ${currentStep(b)}</div>
        <div class="small">Aucune agence n’a été touchée.</div></div>
      <a class="btn btn-small" href="/versions/${b.id}">Voir et relancer</a>
    </section>`;
  }
  const changes = b.changes.length;
  return html`<section class="notice notice-accent version-note" aria-label="Nouvelle version">
    <div class="version-note-text">
      <div><strong>Nouvelle version disponible : <code>${b.tag}</code></strong> <span class="small muted">sur ${b.branch}</span></div>
      <div>« ${subject(b.message)} » <span class="small muted">· ${b.author} · ${ago(b.committedAt ?? b.detectedAt, now)}</span></div>
      <div class="small muted">${plural(note.behind, 'agence à mettre à jour', 'agences à mettre à jour')}${changes && b.changesBase ? html` · ${plural(changes, 'changement', 'changements')} depuis <code>${b.changesBase}</code>` : ''}</div>
    </div>
    <div class="version-note-actions">
      <a class="btn btn-small" href="/versions/${b.id}">Voir les changements</a>
      ${canRun && oneClick.agencyIds.length
        ? html`<form method="post" action="/versions/${b.id}/build" class="inline"
            data-confirm="Construire ${b.tag} (≈ 15 min) puis mettre à jour, une à la fois : ${oneClick.names.join(' → ')} ?">
            ${csrfField(chrome.csrf)}<input type="hidden" name="mode" value="deploy" />
            ${oneClick.agencyIds.map((id) => html`<input type="hidden" name="agency" value="${id}" />`)}
            <button class="btn btn-small btn-accent" type="submit">Reconstruire et déployer</button></form>`
        : ''}
    </div>
  </section>`;
}

// ---------- the Versions list ----------

export function versionsPage(input: { chrome: Chrome; builds: Build[]; now: Date; fleetVersion: string | null; branch: string; watching: boolean; flash?: string }): Html {
  const canCheck = can(input.chrome.role, 'release.manage');
  const body = html`
    <header class="page-head">
      <div><h1>Versions</h1>
        <p class="muted">Chaque nouveau commit sur <code>${input.branch}</code> du CRM apparaît ici.
          « Reconstruire et déployer » construit les images sur le serveur puis met à jour les agences, une à la fois.
          ${input.fleetVersion ? html`Les agences tournent en <code>${input.fleetVersion}</code>.` : ''}</p>
        ${input.watching ? '' : html`<p class="small text-warn">La surveillance automatique est coupée (CRM_WATCH_MINUTES=0) : utilisez « Vérifier maintenant ».</p>`}</div>
      <div class="actions">
        ${canCheck ? html`<form method="post" action="/versions/check" class="inline">${csrfField(input.chrome.csrf)}<button class="btn" type="submit">Vérifier maintenant</button></form>` : ''}
      </div>
    </header>
    ${input.flash ? html`<div class="notice notice-info">${input.flash}</div>` : ''}
    ${input.builds.length
      ? html`<div class="table-wrap"><table class="table cards-sm">
          <thead><tr><th>Version</th><th>Commit</th><th>Vu</th><th>État</th></tr></thead>
          <tbody>${input.builds.map((b) => {
            const st = BUILD_STATUS[b.status];
            return html`<tr>
              <td class="nowrap"><a href="/versions/${b.id}"><code>${b.tag}</code></a>${b.tag === input.fleetVersion ? html` <span class="small muted">(en service)</span>` : ''}</td>
              <td data-label="Commit"><a href="/versions/${b.id}">${subject(b.message)}</a><div class="small muted">${b.author}${b.changes.length ? ` · ${plural(b.changes.length, 'changement', 'changements')}` : ''}</div></td>
              <td data-label="Vu" title="${dateTime(b.detectedAt)}">${ago(b.detectedAt, input.now)}</td>
              <td data-label="État">${pill(st.label, st.tone)}${b.status === 'running' ? html`<div class="small muted">${currentStep(b)}</div>` : ''}</td>
            </tr>`;
          })}</tbody></table></div>`
      : html`<div class="empty"><h2>Aucune version vue pour l’instant</h2>
          <p class="muted">La Console regarde la branche ${input.branch} du CRM toutes les quelques minutes. Le prochain commit poussé apparaîtra ici et sur la page Agences.</p></div>`}`;
  return page('Versions', body, { ...input.chrome, active: 'versions' });
}

// ---------- one build ----------

export function buildPage(input: {
  chrome: Chrome;
  build: Build;
  now: Date;
  agencies: Agency[];
  defaultIds: string[];
  rollout: BuildRollout | null;
  logs: { id: string; at: Date; line: string }[];
  refs: { migrate: string; runtime: string };
  error?: string;
}): Html {
  const b = input.build;
  const st = BUILD_STATUS[b.status];
  const live = input.agencies.filter((a) => a.status === 'active' || a.status === 'suspended');
  const active = b.status === 'queued' || b.status === 'running';
  const canRun = can(input.chrome.role, 'release.manage') && can(input.chrome.role, 'agency.upgrade');
  // Starting again while this build's rollout runs would be refused: show the progress, not the form.
  const rolling = input.rollout?.rollout.status === 'running';
  const showForm = canRun && !active && !rolling;
  const picked = new Set(b.status === 'failed' && b.agencyIds.length ? b.agencyIds : input.defaultIds);
  const ordered = [...live].sort((x, y) => {
    const ix = input.defaultIds.indexOf(x.id);
    const iy = input.defaultIds.indexOf(y.id);
    return (ix < 0 ? 999 : ix) - (iy < 0 ? 999 : iy);
  });
  const startForm = html`<form method="post" action="/versions/${b.id}/build" class="card stack" id="build-form">
          ${csrfField(input.chrome.csrf)}
          <div class="card-head"><h2>${b.status === 'failed' ? 'Relancer' : b.status === 'succeeded' ? 'Redéployer' : 'Reconstruire et déployer aux agences'}</h2></div>
          <p class="small muted">Construit <code>${input.refs.migrate}</code> puis <code>${input.refs.runtime}</code> sur le serveur
            (≈ 15 min, une construction à la fois, builder limité à 3 CPU), vérifie qu’elles sont dans le registre, puis met à jour les agences cochées
            <strong>une à la fois</strong> : sauvegarde, migrations, redéploiement, contrôle. Si la version ne démarre pas, l’agence revient seule à sa version
            précédente et le déploiement s’arrête : les suivantes ne sont pas touchées.${b.status === 'failed' ? ' Les images déjà construites ne sont pas refaites.' : ''}</p>
          ${live.length
            ? html`<fieldset class="checks"><legend>Agences, dans l’ordre</legend>
                ${ordered.map((a) => {
                  const current = a.imageTag === b.tag;
                  return html`<label class="check"><input type="checkbox" name="agency" value="${a.id}" ${picked.has(a.id) ? 'checked' : ''} /> ${a.name}
                    <span class="muted small">${current ? '(déjà sur cette version)' : `(actuellement ${a.imageTag ?? 'inconnue'})`}</span></label>`;
                })}
              </fieldset>
              <label>Commencer par <select name="first"><option value="">l’ordre ci-dessus</option>${ordered.map((a) => html`<option value="${a.id}">${a.name}</option>`)}</select></label>`
            : html`<p class="small muted">Aucune agence en service : seules les images seront construites.</p>`}
          <div class="actions">
            <button class="btn btn-accent" type="submit" name="mode" value="deploy">${b.status === 'failed' ? 'Relancer et déployer' : 'Reconstruire et déployer'}</button>
            <button class="btn" type="submit" name="mode" value="build">Construire seulement</button>
          </div>
        </form>`;
  const body = html`
    <header class="page-head">
      <div><p class="crumbs"><a href="/versions">Versions</a> /</p>
        <h1>Version <code>${b.tag}</code> <span id="build-status">${pill(st.label, st.tone)}</span></h1>
        <p class="muted">« ${subject(b.message)} » · ${b.author} · ${dateTime(b.committedAt ?? b.detectedAt)}
          ${b.url ? html` · <a href="${b.url}" target="_blank" rel="noopener">voir sur GitHub</a>` : ''}</p></div>
      <div class="actions">
        ${canRun && (b.status === 'available' || b.status === 'failed')
          ? html`<form method="post" action="/versions/${b.id}/dismiss" class="inline" data-confirm="Ignorer cette version ? Sa note disparaît jusqu’au prochain commit.">
              ${csrfField(input.chrome.csrf)}<button class="btn" type="submit">Ignorer</button></form>`
          : ''}
      </div>
    </header>
    ${input.error ? html`<div class="notice notice-danger">${input.error}</div>` : ''}
    <div class="notice notice-danger" id="build-error" ${b.error ? '' : 'hidden'}>${b.error ?? ''}</div>

    ${showForm && b.status !== 'succeeded' ? startForm : ''}

    ${b.steps.length
      ? html`<section class="card" aria-label="Construction">
          <div class="card-head"><h2>Construction</h2><span class="small muted" id="build-when">${b.startedAt ? `lancée ${dateTime(b.startedAt)}${b.attempts > 1 ? ` · tentative ${b.attempts}` : ''}` : ''}</span></div>
          ${stepList(b.steps, 'build-checklist')}
        </section>`
      : ''}

    <section class="card" id="build-rollout" ${input.rollout ? '' : 'hidden'} aria-label="Déploiement aux agences">${input.rollout ? rolloutBlock(input.rollout) : ''}</section>

    ${showForm && b.status === 'succeeded' ? html`<details class="redeploy" id="redeploy"><summary>Redéployer cette version</summary>${startForm}</details>` : ''}

    ${b.steps.length
      ? html`<details class="card" id="log-box" ${active ? 'open' : ''}><summary>Journal de construction</summary><pre class="log" id="log">${input.logs.map((l) => `${new Date(l.at).toISOString().slice(11, 19)}  ${l.line}\n`).join('')}</pre></details>`
      : ''}

    ${b.changes.length
      ? html`<section class="card" aria-label="Changements">
          <div class="card-head"><h2>${plural(b.changes.length, 'changement', 'changements')} depuis <code>${b.changesBase}</code></h2></div>
          <ul class="commit-list">${[...b.changes].reverse().map(
            (c) => html`<li><a href="${c.url}" target="_blank" rel="noopener"><code>${c.sha.slice(0, 8)}</code></a> ${subject(c.message)} <span class="small muted">· ${c.author}</span></li>`,
          )}</ul>
        </section>`
      : ''}
    ${jsonScript('build-data', { id: b.id, status: b.status, lastLogId: Number(input.logs.at(-1)?.id ?? 0), hints: STEP_HINTS, icons: STEP_ICON })}`;
  return page(`Version ${b.tag}`, body, { ...input.chrome, active: 'versions' }, { scripts: ['build.js'] });
}

/** The rollout a build started: one block per agency, with its upgrade steps. Also rendered by build.js from the poll. */
function rolloutBlock(r: BuildRollout): Html {
  const st = ROLLOUT_STATUS[r.rollout.status];
  const done = r.items.filter((i) => i.state === 'succeeded').length;
  return html`<div class="card-head"><h2>Déploiement aux agences ${pill(st.label, st.tone)}</h2><span class="small muted">${done}/${r.items.length} à jour</span></div>
    ${r.rollout.error ? html`<div class="notice notice-danger small">${r.rollout.error}<br />Relancez l’opération de cette agence : si elle réussit, la suite reprend.</div>` : ''}
    <ol class="rollout-agencies">${r.items.map((i) => {
      const s = ITEM_STATE[i.state];
      return html`<li class="rollout-agency">
        <div class="rollout-agency-head"><span class="strong">${i.name}</span> ${pill(s.label, s.tone)} ${i.jobId ? html`<a class="small" href="/jobs/${i.jobId}">détail et journal</a>` : ''}</div>
        ${i.steps.length && i.state !== 'todo' ? stepList(i.steps, undefined, true) : ''}
      </li>`;
    })}</ol>`;
}
