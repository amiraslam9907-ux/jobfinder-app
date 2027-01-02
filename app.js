'use strict';
const VERSION = '1.1.0'; // keep in sync with sw.js

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = u => /^https?:\/\//i.test(u || '') ? u : '';
const FEED = './data/feed.json';

/* ---------- storage (this phone only) ---------- */
const KEY = 'jobfinder-phone-v1';
const DEFAULT_FILTERS = { q: '', min: null, family: '', munich: false, remote: false, english: false, fresh: false, sort: 'score' };
let db = { code: '', mine: {}, filters: { ...DEFAULT_FILTERS } };
try {
  const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
  if (saved) db = { ...db, ...saved, filters: { ...DEFAULT_FILTERS, ...saved.filters, q: '' } };
} catch { /* start fresh */ }
function persist() {
  try { localStorage.setItem(KEY, JSON.stringify(db)); return true; }
  catch { toast('Could not save: phone storage is full'); return false; }
}
// db.mine[id] = { status: 'new' | 'saved' | 'applied' | 'hidden', notes, at, job, advice, reason }
// The job is copied in full, so saved and applied jobs stay readable after they leave the feed.

let feed = null;       // decrypted: { updated, jobs, mine, families, min_score_default }
let feedNote = '';     // why the list may be out of date
let tab = 'feed';
let openId = null;
let limit = 40;
let skill = '';         // set by tapping a skill in Skill insights
let filtersBefore = null; // your own filters, put back when you leave the skill
let skillsEnglish = false;

/* ---------- encrypted feed ---------- */
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const normalizeCode = c => c.toLowerCase().replace(/[^a-z0-9]/g, '');

async function decrypt(box, code) {
  const raw = await crypto.subtle.importKey('raw', new TextEncoder().encode(normalizeCode(code)), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(box.salt), iterations: box.iterations },
    raw, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  let zipped;
  try { zipped = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, key, unb64(box.data)); }
  catch { throw new Error('wrong-code'); }
  const stream = new Blob([zipped]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text());
}

async function fetchFeed() { // sw.js answers with the last good copy when offline
  const r = await fetch(FEED, { cache: 'no-cache' });
  if (!r.ok) throw new Error('unavailable');
  feedNote = r.headers.get('X-From-Cache') ? 'Offline: showing the last downloaded list.' : '';
  return r.json();
}

let lastIv = null;
async function loadFeed(code) {
  const box = await fetchFeed();
  if (feed && box.iv === lastIv) return false;
  // defaults: a list downloaded before version 1.1 has no recommendations or skills
  feed = { advice: {}, hide_reasons: [], skills: null, ...await decrypt(box, code) };
  lastIv = box.iv;
  // first time only: bring over what was saved / applied / hidden on the PC. The phone's own choices win.
  for (const j of feed.mine) {
    if (db.mine[j.id]) continue;
    const { status, notes, reason, ...job } = j;
    db.mine[j.id] = { status, notes: notes || '', at: Date.now(), job, ...(reason && { reason }) };
  }
  // keep a copy of the recommendations too, for when a saved job leaves the feed
  for (const [id, m] of Object.entries(db.mine)) {
    if (['saved', 'applied'].includes(m.status) && feed.advice[id]) m.advice = feed.advice[id];
  }
  return true;
}

/* ---------- helpers ---------- */
const statusOf = id => db.mine[id]?.status || 'new';
const jobById = id => feed?.jobs.find(j => j.id === id) || db.mine[id]?.job;
const adviceFor = id => feed?.advice[id] || db.mine[id]?.advice;
const scoreClass = s => s >= 65 ? 'good' : s >= 45 ? 'mid' : 'low';
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function ago(d) {
  if (!d) return '';
  const [y, m, day] = d.slice(0, 10).split('-').map(Number);
  const t = new Date();
  const days = Math.round((new Date(t.getFullYear(), t.getMonth(), t.getDate()) - new Date(y, m - 1, day)) / 86400000);
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : days < 60 ? `${days} days ago` : `${Math.round(days / 30.4)} months ago`;
}
function toast(msg, undo) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button type="button">Undo</button>' : ''}`;
  el.hidden = false;
  if (undo) el.querySelector('button').onclick = () => { el.hidden = true; undo(); };
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, undo ? 6000 : 2500);
}

function setStatus(id, status, reason) {
  const before = db.mine[id] ? { ...db.mine[id] } : null;
  const job = jobById(id);
  db.mine[id] = { notes: '', ...before, status, at: Date.now(), job, advice: adviceFor(id), reason };
  if (!['saved', 'applied'].includes(status)) delete db.mine[id].advice;
  if (!persist()) { restore(id, before); return; }
  const msg = { saved: 'Saved', applied: 'Marked as applied', hidden: 'Hidden', new: 'Moved back to Jobs' }[status];
  toast(msg, () => { restore(id, before); persist(); render(); if (openId) renderDetail(); });
}
function restore(id, before) { if (before) db.mine[id] = before; else delete db.mine[id]; }

/* ---------- lists ---------- */
function leaveSkill() {
  if (filtersBefore) { db.filters = filtersBefore; persist(); }
  skill = ''; filtersBefore = null;
}
function visibleJobs() {
  const f = db.filters, min = f.min ?? feed.min_score_default, q = f.q.trim().toLowerCase();
  const d = new Date(); d.setDate(d.getDate() - 1);
  const yesterday = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const list = feed.jobs.filter(j => statusOf(j.id) === 'new' && j.score >= min
    && (!skill || j.job_skills.includes(skill))
    && (!f.family || j.role_family === f.family)
    && (!f.munich || j.munich) && (!f.remote || j.remote)
    && (!f.english || !['likely', 'required'].includes(j.german_level))
    && (!f.fresh || (j.posted_at || j.first_seen || '').slice(0, 10) >= yesterday)
    && (!q || `${j.title} ${j.company} ${j.location} ${j.description}`.toLowerCase().includes(q)));
  const date = j => j.posted_at || j.first_seen || '';
  const by = { score: (a, b) => b.score - a.score, cv: (a, b) => b.cv_score - a.cv_score || b.score - a.score,
    date: (a, b) => date(b).slice(0, 10).localeCompare(date(a).slice(0, 10)) || b.score - a.score };
  return list.sort(by[f.sort] || by.score);
}
const myJobs = status => Object.entries(db.mine).filter(([, m]) => m.status === status && m.job)
  .sort((a, b) => b[1].at - a[1].at).map(([id, m]) => ({ ...m.job, id }));

function tags(j) {
  return [
    feed?.families[j.role_family] && `<span class="tag fam">${esc(feed.families[j.role_family])}</span>`,
    j.remote ? '<span class="tag">Remote possible</span>' : '',
    ['likely', 'required'].includes(j.german_level) && `<span class="tag warn">${j.german_level === 'required' ? 'German required' : 'Posting in German'}</span>`,
    j.age_penalty > 0 && '<span class="tag warn">Old posting</span>',
  ].filter(Boolean).join('');
}
const card = j => `
  <button type="button" class="card job" data-open="${esc(j.id)}">
    <span class="body"><b>${esc(j.title)}</b><span>${esc(j.company)}</span>
      <span class="muted clamp">${esc(j.location)}</span>
      <span class="tags">${tags(j)}<span class="muted">${ago(j.posted_at || j.first_seen)}</span></span></span>
    <span class="score ${scoreClass(j.score)}"><small>Match</small>${Math.round(j.score ?? 0)}</span>
  </button>`;

function feedResults() {
  const jobs = visibleJobs();
  $('#sub').textContent = plural(jobs.length, 'job');
  $('#results').innerHTML = jobs.length
    ? jobs.slice(0, limit).map(card).join('') + (jobs.length > limit ? '<button type="button" class="btn wide" data-act="more">Show more</button>' : '')
    : '<p class="empty">No jobs match these filters.<br>Try a lower minimum match or clear a filter.</p>';
}

const VIEWS = {
  feed() {
    const f = db.filters, min = f.min ?? feed.min_score_default;
    const chip = (k, label) => `<button type="button" class="chip ${f[k] ? 'on' : ''}" aria-pressed="${!!f[k]}" data-toggle="${k}">${label}</button>`;
    const age = feed.updated ? (Date.now() - new Date(feed.updated)) / 86400000 : 0;
    const note = [feedNote, age > 2 ? `This list is ${Math.floor(age)} days old.` : ''].filter(Boolean).join(' ');
    $('#view').innerHTML = `
      ${note ? `<div class="notice">${esc(note)}</div>` : ''}
      <input id="q" type="search" placeholder="Search title, company, city…" aria-label="Search jobs" value="${esc(f.q)}" autocomplete="off">
      ${skill ? `<div class="chips"><button type="button" class="chip on" data-act="clearSkill" aria-label="Remove skill filter ${esc(skill)}">Skill: ${esc(skill)} ✕</button></div>` : ''}
      <div class="chips scroll">${Object.entries({ '': 'All', ...feed.families, other: 'Other' })
        .map(([k, v]) => `<button type="button" class="chip ${f.family === k ? 'on' : ''}" aria-pressed="${f.family === k}" data-family="${esc(k)}">${esc(v)}</button>`).join('')}</div>
      <div class="chips scroll">${chip('munich', 'Munich')}${chip('remote', 'Remote')}${chip('english', 'English only')}${chip('fresh', 'New since yesterday')}</div>
      <div class="row">
        <label for="min">Min. match <b id="minVal">${min}</b></label>
        <input id="min" type="range" min="30" max="90" step="5" value="${min}">
        <select id="sort" aria-label="Sort by">${[['score', 'Best match'], ['cv', 'CV match'], ['date', 'Newest']]
          .map(([k, v]) => `<option value="${k}" ${f.sort === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      </div>
      <div id="results"></div>`;
    feedResults();
  },
  saved() { listView('saved', 'Nothing saved yet.<br>Open a job and tap <b>Save</b>.'); },
  applied() { listView('applied', 'No applications yet.<br>Tap <b>I applied</b> on a job after you apply.'); },
  skills() {
    if (!feed.skills) { $('#view').innerHTML = '<p class="empty">Skill insights arrive with the next job list.</p>'; return; }
    const data = feed.skills[skillsEnglish ? 'english' : 'all'];
    $('#sub').textContent = '';
    const row = (s, f) => `<button type="button" class="skill" data-skill="${esc(s.name)}" data-fam="${esc(f.key)}">
        <span class="line"><b>${esc(s.name)}</b><span class="tag st-${esc(s.status.toLowerCase())}">${esc(s.status)} · ${s.have}</span></span>
        <progress max="100" value="${s.pct}" aria-hidden="true"></progress>
        <span class="line muted"><span>In ${Math.round(s.pct)}% of jobs${trend(s.trend)}</span><span class="why">${esc(s.evidence)}</span></span></button>`;
    $('#view').innerHTML = `
      <p class="hint">What jobs in your fields ask for most, and how well your CV shows it (0–100). Tap a skill to see its jobs.</p>
      <div class="chips"><button type="button" class="chip ${skillsEnglish ? 'on' : ''}" aria-pressed="${skillsEnglish}" data-act="skillsEnglish">English postings only</button></div>
      ${data.families.map(f => `<h2>${esc(f.label)}</h2><div class="card">${f.job_count ? `
        <div class="line"><span class="muted">Based on ${plural(f.job_count, 'job')}${f.job_count < 30 ? ' (small sample)' : ''}</span>
          <span class="${scoreClass(f.readiness ?? 0)}"><b>${f.readiness ?? '–'}</b> readiness</span></div>
        ${f.biggest_gap ? `<div class="notice warn">Biggest gap: <b>${esc(f.biggest_gap.name)}</b>, in ${f.biggest_gap.count} of ${plural(f.job_count, 'job')}</div>` : ''}
        ${f.skills.slice(0, data.top_n).map(s => row(s, f)).join('')}
        ${f.skills.length > data.top_n ? `<details><summary>Show ${f.skills.length - data.top_n} more</summary>${f.skills.slice(data.top_n).map(s => row(s, f)).join('')}</details>` : ''}
        ${f.discovered.length ? `<p class="hint">Also mentioned often: ${f.discovered.map(d => esc(d.term)).join(', ')}</p>` : ''}`
        : '<p class="empty">No jobs in this field yet.</p>'}</div>`).join('')}`;
  },
  more() {
    const hidden = myJobs('hidden');
    $('#sub').textContent = '';
    $('#view').innerHTML = `
      <h2>Job list</h2>
      <div class="card"><p>Last refreshed: <b>${feed.updated ? esc(new Date(feed.updated).toLocaleString()) : 'unknown'}</b></p>
        <button type="button" class="btn" data-act="reload">Check for new jobs</button></div>
      <h2>Backup</h2>
      <div class="card"><p>Saved jobs, applications and notes are stored only on this phone. Export a backup now and then.</p>
        <div class="btns"><button type="button" class="btn" data-act="export">Export</button>
        <label class="btn">Import<input type="file" id="import" accept="application/json,.json" class="sr"></label></div></div>
      <h2>Hidden jobs (${hidden.length})</h2>
      ${hidden.map(card).join('') || '<p class="empty">No hidden jobs.</p>'}
      <h2>Access</h2>
      <div class="card"><p>Forget the access code on this phone. Your saved jobs stay here.</p>
        <button type="button" class="btn" data-act="lock">Lock app</button></div>
      <p class="hint">Version ${VERSION}</p>`;
  },
};
function listView(status, empty) {
  const jobs = myJobs(status);
  $('#sub').textContent = jobs.length ? plural(jobs.length, 'job') : '';
  $('#view').innerHTML = jobs.map(card).join('') || `<p class="empty">${empty}</p>`;
}

const trend = t => t == null || Math.abs(t) < 1 ? '' : ` ${t > 0 ? '▲' : '▼'}${Math.abs(Math.round(t))}`;
const TITLES = { feed: 'Jobs', saved: 'Saved', applied: 'Applied', skills: 'Skill insights', more: 'More' };
function render() {
  if (!feed) return;
  $('#tabs').hidden = false;
  $('#title').textContent = TITLES[tab];
  document.querySelectorAll('#tabs button').forEach(b => {
    b.classList.toggle('on', b.dataset.tab === tab);
    if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    const badge = b.querySelector('.badge');
    if (badge) { const n = myJobs(b.dataset.tab).length; badge.textContent = n; badge.hidden = !n; }
  });
  VIEWS[tab]();
}

/* ---------- CV recommendations (calculated on the PC / during the refresh) ---------- */
const KINDS = { missing: 'Missing', weak: 'Weak', related: 'Weak (related skill)', phrase: 'Job wording' };
const adviceItems = a => [...a.missing, ...a.weak, ...a.phrases];
const gain = (g, unit = '') => g >= 0.5 ? `+${Math.round(g)}${unit}` : g > 0 ? `+<1${unit}` : '±0';
function adviceHtml(a) {
  if (!a) return '';
  if (a.error) return `<p class="hint">${esc(a.error)}</p>`;
  let n = 0;
  const section = (title, list) => list.length ? `<h3>${title}</h3>${list.map(it => `<div class="rec"><span class="num">${++n}</span>
      <div><b>${esc(it.name)}</b> <span class="gain">${esc(gain(it.kw_gain, '%'))} keywords</span><p>${esc(it.tip)}</p></div></div>`).join('')}` : '';
  const total = adviceItems(a).length;
  return `<details class="card advice"><summary><b>CV recommendations</b><span class="muted">${total || 'none needed'}</span></summary>
    <div class="line"><span>Keyword coverage</span><b>${a.kw_now}% → ${a.kw_after}%</b></div>
    <div class="line"><span>CV match</span><b>${Math.round(a.cv_now)} → ${Math.round(a.cv_after)}</b></div>
    <div class="line"><span>Overall match</span><b>${Math.round(a.overall_now)} → ${Math.round(a.overall_after)}</b></div>
    <p class="hint">${total ? 'If you add everything below that you genuinely have.' : 'Your CV already covers what this job asks for.'}</p>
    ${section('Missing from your CV', a.missing)}${section('In your CV, but weak', a.weak)}${section("Job wording your CV doesn't use", a.phrases)}
    ${a.blockers.length ? `<h3>Not fixable by editing</h3><ul>${a.blockers.map(b => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}
    ${total ? '<button type="button" class="btn wide" data-act="copyRecs">Copy for CV Tailor</button>' : ''}</details>`;
}
function adviceText(a) { // same format as the PC app, so CV Tailor understands both
  return [`JOB: ${a.job.title} | ${a.job.company}`,
    `RECOMMENDATIONS FROM JOBFINDER (keyword coverage ${a.kw_now}% -> ${a.kw_after}% if all applied):`,
    ...adviceItems(a).map((it, i) => `${i + 1}. [${KINDS[it.kind] || it.kind}] ${it.name} (job mentions it ${it.mentions}x, +${Math.round(it.kw_gain)}% keywords): ${it.tip}`),
    ...(a.blockers.length ? ['', 'NOT FIXABLE BY EDITING:', ...a.blockers.map(b => '- ' + b)] : []),
    '', 'JOB REQUIREMENTS (excerpt):', a.req_excerpt || '(none)'].join('\n');
}

/* ---------- hide reasons ---------- */
function openHide() {
  $('#hideTags').innerHTML = feed.hide_reasons.map(r => `<button type="button" class="chip" aria-pressed="false" data-reason="${esc(r.key)}">${esc(r.label)}</button>`).join('');
  $('#hideText').value = '';
  $('#hideDlg').showModal();
}
const reasonText = r => [...(r?.tags || []).map(t => feed.hide_reasons.find(o => o.key === t)?.label || t), r?.text].filter(Boolean).join(' · ');

/* ---------- job details ---------- */
function renderDetail() {
  const j = jobById(openId);
  if (!j) { closeDetail(); return; }
  const st = statusOf(openId), apply = safeUrl(j.apply_url) || safeUrl(j.url), posting = safeUrl(j.url);
  const action = (s, on, off) => `<button type="button" class="btn ${st === s ? 'on' : ''}" aria-pressed="${st === s}" data-status="${st === s ? 'new' : s}">${st === s ? on : off}</button>`;
  const fact = (k, v) => v ? `<dt>${k}</dt><dd>${esc(v)}</dd>` : '';
  const el = $('#detail');
  el.innerHTML = `
    <div class="bar"><button type="button" class="back" data-act="back">‹ Back</button></div>
    <article>
      <h1>${esc(j.title)}</h1>
      <p class="co">${esc(j.company)}</p>
      <div class="tags">${tags(j)}</div>
      ${j.age_penalty > 0 ? `<div class="notice warn">First posted ${ago(j.posted_at)}. Check it's still open before you apply.</div>` : ''}
      <div class="scores">
        <div class="${scoreClass(j.score)}"><b>${Math.round(j.score ?? 0)}</b>Overall match</div>
        <div class="${scoreClass(j.cv_score)}"><b>${Math.round(j.cv_score ?? 0)}</b>CV match</div>
      </div>
      <div class="btns">${action('saved', '★ Saved', '☆ Save')}${action('applied', '✓ Applied', 'I applied')}${action('hidden', 'Unhide', 'Hide')}</div>
      ${st === 'hidden' && reasonText(db.mine[openId].reason) ? `<div class="notice">Hidden because: ${esc(reasonText(db.mine[openId].reason))}</div>` : ''}
      ${adviceHtml(adviceFor(openId))}
      <dl>${fact('Location', j.location)}${fact('Type', (j.employment_type === 'unknown' ? '' : j.employment_type || '').replace(/_/g, ' '))}${fact('Salary', j.salary)}
        ${fact('Experience', j.years_required != null ? plural(j.years_required, 'year') : '')}${fact('Posted', j.posted_at)}${fact('Source', j.source_label)}</dl>
      ${j.matched_skills?.length ? `<h2>Your skills in this job</h2><div class="tags">${j.matched_skills.map(s => `<span class="tag fam">${esc(s)}</span>`).join('')}</div>` : ''}
      <h2><label for="notes">My notes</label></h2>
      <textarea id="notes" rows="3" placeholder="Contact, salary, interview dates…">${esc(db.mine[openId]?.notes)}</textarea>
      <h2>Description</h2>
      <div class="desc">${esc(j.description || 'No description available. Open the posting for details.')}</div>
      ${posting && posting !== apply ? `<p><a href="${esc(posting)}" target="_blank" rel="noopener">View original posting ↗</a></p>` : ''}
      ${j.source === 'remotive' ? '<p class="hint">Job listing provided by <a href="https://remotive.com" target="_blank" rel="noopener">Remotive</a>.</p>' : ''}
    </article>
    ${apply ? `<div class="apply"><a class="btn fill wide" href="${esc(apply)}" target="_blank" rel="noopener">Apply ↗</a></div>` : ''}`;
}
function openDetail(id) {
  openId = id;
  renderDetail();
  $('#detail').hidden = false;
  $('#detail').scrollTop = 0;
  document.body.classList.add('locked');
  history.pushState({ job: id }, ''); // so the iPhone's swipe-back gesture closes the job
}
function closeDetail() {
  openId = null;
  if ($('#hideDlg').open) $('#hideDlg').close();
  $('#detail').hidden = true;
  document.body.classList.remove('locked');
  const y = window.scrollY;
  render();
  window.scrollTo(0, y);
}
window.addEventListener('popstate', () => { if (openId) closeDetail(); });

/* ---------- unlock screen ---------- */
function showUnlock(message = '') {
  $('#tabs').hidden = true;
  $('#title').textContent = 'JobFinder';
  $('#sub').textContent = '';
  $('#view').innerHTML = `<form id="unlock" class="card">
    <h2><label for="code">Access code</label></h2>
    <input id="code" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="xxxxx-xxxxx-xxxxx-xxxxx" required>
    <p class="hint" role="alert">${esc(message || 'You only need to enter this once on this phone.')}</p>
    <button class="btn fill wide">Unlock</button></form>`;
}
function explain(e) {
  if (e.message === 'wrong-code') return "That code doesn't open the job list. Check it and try again.";
  if (typeof DecompressionStream === 'undefined') return 'This app needs iOS 16.4 or newer.';
  return "Couldn't load the job list. Check your internet connection and try again.";
}

/* ---------- backup ---------- */
async function exportBackup() {
  const name = `jobfinder-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([JSON.stringify({ app: 'jobfinder', version: 1, mine: db.mine })], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
async function importBackup(file) {
  const before = db.mine;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'jobfinder' || !data.mine || typeof data.mine !== 'object') throw new Error();
    const clean = {};
    for (const [id, m] of Object.entries(data.mine)) {
      if (!['new', 'saved', 'applied', 'hidden'].includes(m?.status)) throw new Error();
      clean[id] = { status: m.status, notes: String(m.notes || ''), at: +m.at || 0, job: m.job,
        ...(m.advice && { advice: m.advice }), ...(m.reason && { reason: m.reason }) };
    }
    db.mine = { ...db.mine };
    for (const [id, m] of Object.entries(clean)) if (!db.mine[id] || m.at >= db.mine[id].at) db.mine[id] = m; // newest wins
    if (!persist()) { db.mine = before; return; }
    render();
    toast('Backup imported');
  } catch { db.mine = before; toast("That isn't a JobFinder backup file"); }
}

/* ---------- events ---------- */
document.addEventListener('click', async e => {
  const el = e.target.closest('button'); if (!el) return;
  const d = el.dataset;
  if (d.tab) { leaveSkill(); tab = d.tab; limit = 40; render(); window.scrollTo(0, 0); }
  else if (d.open) openDetail(d.open);
  else if (d.status === 'hidden') openHide();
  else if (d.status) { setStatus(openId, d.status); renderDetail(); }
  else if (d.reason) { el.classList.toggle('on'); el.setAttribute('aria-pressed', el.classList.contains('on')); }
  else if (d.act === 'hideCancel') $('#hideDlg').close();
  else if (d.act === 'hideOk') {
    const tags = [...document.querySelectorAll('#hideTags .on')].map(c => c.dataset.reason);
    $('#hideDlg').close();
    setStatus(openId, 'hidden', { tags, text: $('#hideText').value.trim() });
    history.back();
  }
  else if (d.skill) { // all jobs in the list asking for this skill
    leaveSkill();
    filtersBefore = { ...db.filters };
    skill = d.skill; tab = 'feed'; limit = 40;
    db.filters = { ...DEFAULT_FILTERS, family: d.fam, min: 30 };
    render(); window.scrollTo(0, 0);
  }
  else if (d.act === 'clearSkill') { leaveSkill(); render(); }
  else if (d.act === 'skillsEnglish') { skillsEnglish = !skillsEnglish; render(); }
  else if (d.act === 'copyRecs') {
    try { await navigator.clipboard.writeText(adviceText(adviceFor(openId))); toast('Copied. Paste it into CV Tailor.'); }
    catch { toast("Couldn't copy"); }
  }
  else if (d.toggle) { db.filters[d.toggle] = !db.filters[d.toggle]; limit = 40; persist(); keepScroll(); }
  else if ('family' in d) { db.filters.family = d.family; limit = 40; persist(); keepScroll(); }
  else if (d.act === 'more') { limit += 40; feedResults(); }
  else if (d.act === 'back') history.back();
  else if (d.act === 'export') exportBackup();
  else if (d.act === 'lock') { db.code = ''; persist(); feed = null; lastIv = null; showUnlock(); }
  else if (d.act === 'reload') {
    el.disabled = true;
    try { const changed = await loadFeed(db.code); persist(); render(); toast(feedNote || (changed ? 'Job list updated' : 'Already up to date')); }
    catch (err) { toast(explain(err)); el.disabled = false; }
  }
});
function keepScroll() { // redraw the filters without the chip rows jumping back to the start
  const x = [...document.querySelectorAll('.scroll')].map(s => s.scrollLeft);
  render();
  document.querySelectorAll('.scroll').forEach((s, i) => { s.scrollLeft = x[i]; });
}
document.addEventListener('input', e => {
  if (e.target.id === 'q') { db.filters.q = e.target.value; limit = 40; feedResults(); }
  if (e.target.id === 'min') { db.filters.min = +e.target.value; $('#minVal').textContent = e.target.value; limit = 40; feedResults(); }
  if (e.target.id === 'notes') {
    const m = db.mine[openId];
    db.mine[openId] = { status: 'new', job: jobById(openId), ...m, notes: e.target.value, at: Date.now() };
    persist();
  }
});
document.addEventListener('change', e => {
  if (e.target.id === 'min') persist();
  if (e.target.id === 'sort') { db.filters.sort = e.target.value; persist(); feedResults(); }
  if (e.target.id === 'import' && e.target.files[0]) importBackup(e.target.files[0]);
});
document.addEventListener('submit', async e => {
  if (e.target.id !== 'unlock') return;
  e.preventDefault();
  const code = $('#code').value, b = e.target.querySelector('button');
  b.disabled = true; b.textContent = 'Unlocking…';
  try { await loadFeed(code); db.code = code; persist(); render(); }
  catch (err) { showUnlock(explain(err)); $('#code').value = code; }
});

/* ---------- start ---------- */
async function start() {
  if (!db.code) { showUnlock(); return; }
  $('#sub').textContent = 'Loading…';
  try { await loadFeed(db.code); persist(); render(); }
  catch (err) { showUnlock(explain(err)); $('#code').value = db.code; }
}
start();

document.addEventListener('visibilitychange', async () => { // reopened from the background: look for a newer list
  if (document.visibilityState !== 'visible' || !feed || !db.code) return;
  try { if (await loadFeed(db.code)) { persist(); if (!openId) render(); } } catch { /* keep the current list */ }
});

/* ---------- service worker + update banner ---------- */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').then(reg => {
    const show = worker => { $('#update').hidden = false; $('#updateBtn').onclick = () => worker.postMessage('skipWaiting'); };
    if (reg.waiting && navigator.serviceWorker.controller) show(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      nw.addEventListener('statechange', () => { if (nw.state === 'installed' && navigator.serviceWorker.controller) show(nw); });
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  }).catch(() => {});
  const hadController = !!navigator.serviceWorker.controller; // the very first install must not reload the page
  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !refreshing) { refreshing = true; location.reload(); } });
}
