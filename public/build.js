// Live build page: polls the build every 2 s (steps, log, then each agency's upgrade) until the
// build has ended and its rollout, if any, has ended too.
(() => {
  const data = JSON.parse(document.getElementById('build-data').textContent);
  const list = document.getElementById('build-checklist');
  const log = document.getElementById('log');
  const statusBox = document.getElementById('build-status');
  const errorBox = document.getElementById('build-error');
  const rolloutBox = document.getElementById('build-rollout');
  let lastLogId = data.lastLogId;
  const ended = (s) => s === 'succeeded' || s === 'failed' || s === 'available' || s === 'superseded' || s === 'dismissed';

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  const pill = (p) => el('span', `pill pill-${p.tone}`, p.label);

  function steps(items, compact) {
    const ol = el('ol', `checklist${compact ? ' checklist-compact' : ''}`);
    for (const s of items) {
      const li = el('li', `step step-${s.result}`);
      li.append(el('span', 'step-icon', data.icons[s.result] || ''));
      const body = el('div', 'step-body');
      body.append(el('span', 'step-label', s.label));
      if (s.note) body.append(el('pre', 'step-note', s.note));
      if (s.result === 'failed' && data.hints[s.id]) body.append(el('p', 'step-hint', data.hints[s.id]));
      li.append(body);
      ol.append(li);
    }
    return ol;
  }

  function renderRollout(r) {
    if (!r) return;
    rolloutBox.hidden = false;
    const head = el('div', 'card-head');
    const h2 = el('h2', null, 'Déploiement aux agences ');
    h2.append(pill(r.status));
    head.append(h2, el('span', 'small muted', `${r.done}/${r.items.length} à jour`));
    const parts = [head];
    if (r.error) {
      const n = el('div', 'notice notice-danger small', r.error);
      n.append(document.createElement('br'), 'Relancez l’opération de cette agence : si elle réussit, la suite reprend.');
      parts.push(n);
    }
    const ol = el('ol', 'rollout-agencies');
    for (const i of r.items) {
      const li = el('li', 'rollout-agency');
      const h = el('div', 'rollout-agency-head');
      h.append(el('span', 'strong', i.name), ' ', pill(i.state));
      if (i.jobId) {
        const a = el('a', 'small', 'détail et journal');
        a.href = `/jobs/${i.jobId}`;
        h.append(' ', a);
      }
      li.append(h);
      if (i.steps.length && i.state.key !== 'todo') li.append(steps(i.steps, true));
      ol.append(li);
    }
    parts.push(ol);
    rolloutBox.replaceChildren(...parts);
  }

  async function poll() {
    try {
      const res = await fetch(`/versions/${data.id}/poll?after=${lastLogId}`, { headers: { accept: 'application/json' } });
      if (res.status === 401) return location.assign('/login');
      const j = await res.json();
      // The page was rendered before the build started (form): reload once to show the progress layout.
      if (!list && j.steps.length) return location.reload();
      if (list) list.replaceChildren(...steps(j.steps, false).children);
      statusBox.replaceChildren(pill(j.statusPill));
      errorBox.hidden = !j.error;
      errorBox.textContent = j.error || '';
      renderRollout(j.rollout);
      if (log) {
        const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 30;
        for (const l of j.logs) {
          log.append(`${new Date(l.at).toISOString().slice(11, 19)}  ${l.line}\n`);
          lastLogId = Math.max(lastLogId, l.id);
        }
        if (atBottom) log.scrollTop = log.scrollHeight;
      }
      // Keep going while the build runs, while its rollout runs, and while logs are still coming in.
      const more = !ended(j.status) || (j.rollout && j.rollout.status.key === 'running') || j.logs.length >= 500;
      if (more) setTimeout(poll, j.logs.length >= 500 ? 200 : 2000);
      else if (live) location.reload(); // it just ended: show the form again (retry, redeploy)
    } catch {
      setTimeout(poll, 5000);
    }
  }

  const rolloutRunning = !!(rolloutBox && !rolloutBox.hidden && rolloutBox.querySelector('.card-head .pill-info'));
  const live = !ended(data.status) || rolloutRunning;
  if (live) setTimeout(poll, 1000);
})();
