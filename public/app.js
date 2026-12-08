// House Fixes front end (no build step)
const $app = document.getElementById('app');
const $nav = document.getElementById('nav');
let ME = null;
let FILTER = 'active';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fmtWindow = (a, b) => {
  const s = new Date(a), e = new Date(b);
  const sameDay = s.toDateString() === e.toDateString();
  return `${fmtDate(a)} – ${sameDay ? e.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : fmtDate(b)}`;
};
const ago = (iso) => {
  const m = Math.round((Date.now() - Date.parse(iso)) / 6e4);
  if (m < 60) return `${Math.max(m, 1)} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};
// Event text may contain [[ts:start|end]] markers -> local time window
const richText = (s) => esc(s).replace(/\[\[ts:([^|\]]+)\|([^\]]+)\]\]/g, (_, a, b) => `<b>${esc(fmtWindow(a, b))}</b>`);

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => (t.hidden = true), 3500);
}

async function api(path, opts = {}) {
  const r = await fetch(path, {
    ...opts,
    headers: opts.body && !(opts.body instanceof Blob) ? { 'content-type': 'application/json', ...(opts.headers || {}) } : opts.headers,
    body: opts.body && !(opts.body instanceof Blob) ? JSON.stringify(opts.body) : opts.body,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) { ME = null; route(); throw new Error('Please sign in'); }
  if (!r.ok) throw new Error(data.error || 'Request failed');
  return data;
}

async function uploadFiles(issueId, files, eventId, onProgress) {
  let i = 0;
  for (const f of files) {
    i++;
    onProgress && onProgress(`Uploading ${i} of ${files.length}…`);
    if (f.size > 95 * 1024 * 1024) { toast(`${f.name} is too big (max 95 MB) — skipped`); continue; }
    const q = eventId ? `?event=${eventId}` : '';
    await api(`/api/issues/${issueId}/media${q}`, {
      method: 'POST', body: f, headers: { 'content-type': f.type || 'application/octet-stream', 'x-filename': encodeURIComponent(f.name) },
    });
  }
}

function mediaHtml(list) {
  if (!list.length) return '';
  return `<div class="gallery">${list.map((m) => m.content_type.startsWith('video/')
    ? `<video src="/media/${m.id}" controls preload="metadata" playsinline></video>`
    : `<a href="/media/${m.id}" target="_blank"><img src="/media/${m.id}" loading="lazy" alt="${esc(m.filename)}"></a>`).join('')}</div>`;
}

const statusBadge = (i) => `<span class="badge s-${i.status}">${esc(i.label)}</span>`;
const prioBadge = (p) => p === 'normal' ? '' : `<span class="badge p-${p}">${p === 'urgent' ? 'Urgent' : 'Low'}</span>`;

// ---------- views ----------
function renderNav() {
  if (!ME) { $nav.innerHTML = ''; return; }
  $nav.innerHTML = `<a href="#/settings">${ME.role === 'tenant' ? 'Settings' : 'Text alerts'}</a><button id="logout">Sign out</button>`;
  document.getElementById('logout').onclick = async () => {
    if (ME.role === 'landlord' && !confirm('Signing out means you need the link from the tenant again. Sign out?')) return;
    await api('/api/logout', { method: 'POST' }); ME = null; location.hash = '#/'; route();
  };
}

function viewLogin() {
  $app.innerHTML = `
    <h1>Sign in</h1>
    <div class="card">
      <p class="muted small">Enter your email. We'll send you a one-time sign-in link.</p>
      <form id="f">
        <label for="em">Email</label>
        <input type="email" id="em" required autocomplete="email">
        <p><button class="btn block">Send sign-in link</button></p>
      </form>
      <div id="msg"></div>
    </div>
    <p class="muted small">Landlord? Open the private link the tenant texted you.</p>`;
  document.getElementById('f').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await api('/api/login', { method: 'POST', body: { email: document.getElementById('em').value } });
      document.getElementById('msg').innerHTML = `<p class="note">${esc(r.message)}</p>` +
        (r.devLink ? `<p class="small">Dev mode link: <a href="${esc(r.devLink)}">sign in</a></p>` : '');
    } catch (err) { toast(err.message); }
  };
}

async function viewList() {
  const { issues } = await api('/api/issues');
  const needs = (i) => i.flags.length || (ME.role === 'tenant' && (i.pendingTime || i.status === 'fixed_check'))
    || (ME.role === 'landlord' && ['open', 'seen'].includes(i.status) && !i.pendingTime);
  const groups = {
    active: (i) => !['done', 'cancelled'].includes(i.status),
    attention: needs,
    closed: (i) => ['done', 'cancelled'].includes(i.status),
    all: () => true,
  };
  const names = { active: 'Active', attention: 'Needs attention', closed: 'Closed', all: 'All' };
  const order = ['attention', 'active', 'closed', 'all'];
  const shown = issues.filter(groups[FILTER]);
  const prioOrder = { urgent: 0, normal: 1, low: 2 };
  if (FILTER !== 'closed' && FILTER !== 'all') shown.sort((a, b) => prioOrder[a.priority] - prioOrder[b.priority] || b.id - a.id);

  $app.innerHTML = `
    <h1>${ME.role === 'landlord' ? 'Maintenance requests' : 'Our house issues'}</h1>
    <div class="filters">${order.map((k) =>
      `<button class="chip ${k === FILTER ? 'on' : ''}" data-f="${k}">${names[k]}<span class="n">${issues.filter(groups[k]).length}</span></button>`).join('')}</div>
    ${shown.length ? shown.map((i) => `
      <a class="card" href="#/i/${i.id}">
        <div class="row spread"><span class="title">${esc(i.title)}</span><span class="row">${prioBadge(i.priority)}${statusBadge(i)}</span></div>
        <div class="muted small">#${i.id} · reported ${ago(i.created_at)}${i.sched_start ? ` · visit ${esc(fmtWindow(i.sched_start, i.sched_end))}` : ''}</div>
        ${i.pendingTime ? `<div class="small" style="color:#0d4f8b;font-weight:600;margin-top:6px">${ME.role === 'tenant' ? 'Repair time proposed — please answer' : 'Time proposed — waiting for tenant'}</div>` : ''}
        ${i.flags.map((f) => `<div class="flag">${esc(f)}</div>`).join('')}
      </a>`).join('') : `<p class="muted">Nothing here.</p>`}
    ${ME.role === 'tenant' ? `<a class="btn fab" href="#/new">+ New issue</a>` : ''}`;
  $app.querySelectorAll('[data-f]').forEach((b) => (b.onclick = () => { FILTER = b.dataset.f; viewList(); }));
}

function viewNew() {
  if (ME.role !== 'tenant') { location.hash = '#/'; return; }
  $app.innerHTML = `
    <h1>New issue</h1>
    <form id="f" class="card">
      <label for="t">What's the problem?</label>
      <input type="text" id="t" required maxlength="120" placeholder="e.g. Kitchen sink leaking under cabinet">
      <label for="d">Details</label>
      <textarea id="d" placeholder="Where, since when, anything you tried…"></textarea>
      <label for="p">Priority</label>
      <select id="p"><option value="normal">Normal</option><option value="urgent">Urgent</option><option value="low">Low</option></select>
      <label for="m">Photos / videos</label>
      <input type="file" id="m" accept="image/*,video/*" multiple>
      <p class="muted small">Videos up to 95 MB each (about 1 minute on most phones).</p>
      <p><button class="btn block" id="go">Report issue</button></p>
      <div id="prog" class="muted small"></div>
    </form>`;
  document.getElementById('f').onsubmit = async (e) => {
    e.preventDefault();
    const go = document.getElementById('go'); go.disabled = true;
    try {
      const { id } = await api('/api/issues', { method: 'POST', body: {
        title: document.getElementById('t').value, description: document.getElementById('d').value, priority: document.getElementById('p').value } });
      await uploadFiles(id, [...document.getElementById('m').files], null, (s) => (document.getElementById('prog').textContent = s));
      toast('Issue reported');
      location.hash = `#/i/${id}`;
    } catch (err) { toast(err.message); go.disabled = false; }
  };
}

const ACTION_UI = {
  propose:     { label: 'Propose repair time', cls: '' },
  fixed:       { label: 'Mark fixed', cls: '' },
  waiting:     { label: 'Waiting (parts / contractor)', cls: 'alt' },
  decline:     { label: 'Decline', cls: 'danger' },
  confirm:     { label: 'Confirm fixed → Done', cls: '' },
  reopen:      { label: 'Not fixed — reopen', cls: 'danger' },
  cancel:      { label: 'Cancel issue', cls: 'danger' },
  priority:    { label: 'Change priority', cls: 'alt' },
};

async function viewIssue(id) {
  const d = await api(`/api/issues/${id}`);
  const i = d.issue;
  const issueMedia = d.media.filter((m) => !m.event_id);
  const byEvent = {};
  d.media.filter((m) => m.event_id).forEach((m) => (byEvent[m.event_id] ||= []).push(m));

  let proposalHtml = '';
  if (d.proposal) {
    proposalHtml = `<div class="note"><b>Proposed repair time:</b><br>${esc(fmtWindow(d.proposal.start_at, d.proposal.end_at))}
      ${d.proposal.note ? `<br><span class="small">${esc(d.proposal.note)}</span>` : ''}
      ${ME.role === 'tenant' ? `<div class="actions"><button class="btn" data-a="accept_time">Accept</button><button class="btn alt" data-a="reject_time">Ask for another time</button></div>`
        : `<div class="small muted" style="margin-top:6px">Waiting for the tenant to accept.</div>`}</div>`;
  }
  const mainActions = d.actions.filter((a) => ACTION_UI[a]);

  $app.innerHTML = `
    <p class="small"><a href="#/">← All issues</a></p>
    <div class="row spread"><h1 style="margin:0">${esc(i.title)}</h1></div>
    <div class="row" style="margin:8px 0">${statusBadge(i)}${prioBadge(i.priority)}<span class="muted small">#${i.id} · reported ${fmtDate(i.created_at)}</span></div>
    ${i.status_reason ? `<div class="small"><b>Reason:</b> ${esc(i.status_reason)}</div>` : ''}
    ${i.sched_start && i.status === 'scheduled' ? `<div class="note"><b>Repair visit:</b> ${esc(fmtWindow(i.sched_start, i.sched_end))}</div>` : ''}
    ${i.status === 'fixed_check' && ME.role === 'tenant' ? `<div class="note">The landlord marked this fixed. Please check it, then confirm or reopen.</div>` : ''}
    ${i.flags.map((f) => `<div class="flag">${esc(f)}</div>`).join('')}
    ${proposalHtml}
    ${i.description ? `<div class="card" style="white-space:pre-wrap;margin-top:10px">${esc(i.description)}</div>` : ''}
    ${mediaHtml(issueMedia)}
    ${mainActions.length ? `<div class="actions">${mainActions.map((a) => `<button class="btn ${ACTION_UI[a].cls}" data-a="${a}">${ACTION_UI[a].label}</button>`).join('')}</div>` : ''}

    <h2>History & comments</h2>
    <div class="timeline">${d.events.map((e) => `
      <div class="ev ${e.type}">
        <div class="who">${esc(e.author_name)} <span class="muted small" style="font-weight:400">· ${fmtDate(e.created_at)}</span></div>
        ${e.body ? `<div class="body">${richText(e.body)}</div>` : ''}
        ${mediaHtml(byEvent[e.id] || [])}
      </div>`).join('')}</div>

    <form id="cf" class="card">
      <label for="c">Add a comment</label>
      <textarea id="c" placeholder="Write a message…"></textarea>
      <input type="file" id="cm" accept="image/*,video/*" multiple style="margin-top:8px">
      <p><button class="btn block" id="cgo">Send comment</button></p>
      <div id="cprog" class="muted small"></div>
    </form>`;

  $app.querySelectorAll('[data-a]').forEach((b) => (b.onclick = () => runAction(i, b.dataset.a)));
  document.getElementById('cf').onsubmit = async (e) => {
    e.preventDefault();
    const text = document.getElementById('c').value.trim();
    const files = [...document.getElementById('cm').files];
    if (!text && !files.length) return toast('Write something or add a photo');
    const btn = document.getElementById('cgo'); btn.disabled = true;
    try {
      const { eventId } = await api(`/api/issues/${i.id}/comments`, { method: 'POST', body: { body: text, withMedia: files.length > 0 } });
      await uploadFiles(i.id, files, eventId, (s) => (document.getElementById('cprog').textContent = s));
      viewIssue(i.id);
    } catch (err) { toast(err.message); btn.disabled = false; }
  };
}

// Small modal form helper
function dialogForm(title, inner) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.innerHTML = `<form method="dialog"><h2 style="margin-top:0">${title}</h2>${inner}
      <div class="actions"><button class="btn alt" value="cancel">Back</button><button class="btn" value="ok">OK</button></div></form>`;
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => {
      const vals = Object.fromEntries([...dlg.querySelectorAll('[name]')].map((el) => [el.name, el.value]));
      dlg.remove();
      resolve(dlg.returnValue === 'ok' ? vals : null);
    });
    dlg.showModal();
  });
}

async function runAction(issue, action) {
  let body = { action };
  const reasonBox = (lbl, req) => `<label>${lbl}</label><textarea name="reason" ${req ? 'required' : ''}></textarea>`;
  const pad = (n) => String(n).padStart(2, '0');
  const local = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  let v;
  switch (action) {
    case 'propose': {
      const t = new Date(); t.setDate(t.getDate() + 1); t.setHours(10, 0, 0, 0);
      const t2 = new Date(t); t2.setHours(12);
      v = await dialogForm('Propose repair time',
        `<label>From</label><input type="datetime-local" name="start" required value="${local(t)}">
         <label>To</label><input type="datetime-local" name="end" required value="${local(t2)}">
         ${reasonBox('Note (optional, e.g. who is coming)', false)}`);
      if (!v) return;
      body = { action, start: new Date(v.start).toISOString(), end: new Date(v.end).toISOString(), reason: v.reason };
      break;
    }
    case 'waiting': v = await dialogForm('Waiting for…', reasonBox('Reason (e.g. part ordered, arrives Friday)', true)); break;
    case 'decline': v = await dialogForm('Decline request', reasonBox('Why? (the tenant will see this)', true)); break;
    case 'fixed': v = await dialogForm('Mark as fixed', `<p class="small muted">The tenant will be asked to check and confirm.</p>${reasonBox('What was done (optional)', false)}`); break;
    case 'confirm': v = await dialogForm('Confirm it is fixed', reasonBox('Comment (optional)', false)); break;
    case 'reopen': v = await dialogForm('Reopen issue', reasonBox("What's still wrong? (add photos in a comment after)", true)); break;
    case 'cancel': v = await dialogForm('Cancel issue', reasonBox('Why? (optional, e.g. fixed it ourselves)', false)); break;
    case 'reject_time': v = await dialogForm('Ask for another time', reasonBox('Which times work for you?', false)); break;
    case 'accept_time': v = {}; break;
    case 'priority':
      v = await dialogForm('Change priority', `<select name="priority">${['urgent', 'normal', 'low'].map((p) =>
        `<option ${p === issue.priority ? 'selected' : ''}>${p}</option>`).join('')}</select>`);
      if (!v) return;
      body.priority = v.priority; break;
  }
  if (!v) return;
  if (v.reason !== undefined) body.reason = v.reason;
  try { await api(`/api/issues/${issue.id}/action`, { method: 'POST', body }); viewIssue(issue.id); }
  catch (err) { toast(err.message); }
}

async function viewSettings() {
  const c = await api('/api/contact');
  let landlordHtml = '';
  let link = '';
  if (ME.role === 'tenant') {
    link = (await api('/api/landlord-link')).link;
    const smsBody = encodeURIComponent(`Hi, we now track house maintenance requests here. You can see each issue, propose repair times and comment — no login needed:\n${link}`);
    landlordHtml = `
    <h2>Landlord link</h2>
    <div class="card">
      <p class="small muted">Anyone with this link can see the issues and act as the landlord. Only share it with your landlord.</p>
      <div class="linkbox">${esc(link)}</div>
      <div class="actions">
        <button class="btn" id="copy">Copy link</button>
        <a class="btn alt" href="sms:?&body=${smsBody}">Text it</a>
      </div>
    </div>
    <div class="card">
      <b>Replace link</b>
      <p class="small muted">Use this if the link was shared by mistake. The old link stops working and the landlord is signed out.</p>
      <button class="btn danger" id="regen">Replace link</button>
    </div>`;
  }
  $app.innerHTML = `
    <p class="small"><a href="#/">← All issues</a></p>
    <h1>${ME.role === 'tenant' ? 'Settings' : 'Text alerts'}</h1>
    <h2>${ME.role === 'tenant' ? 'My text alerts' : 'Get text alerts'}</h2>
    <form id="sf" class="card">
      <p class="small muted">Get a text when something changes on an issue (new issue, comment, repair time, status) and a daily reminder if something is overdue.</p>
      ${c.smsReady ? '' : '<p class="note small">Texting is not switched on yet. You can save your number now; texts start once it is ready.</p>'}
      <label for="ph">Mobile number (US)</label>
      <input type="text" id="ph" inputmode="tel" autocomplete="tel" placeholder="650-555-1234" value="${esc(c.phone)}">
      <label style="display:flex;gap:10px;align-items:flex-start;font-weight:400;font-size:16px;margin-top:14px">
        <input type="checkbox" id="ag" style="width:24px;height:24px;flex:none;margin-top:2px" ${c.sms_on ? 'checked' : ''}>
        <span>${esc(c.consentText)} <a href="/privacy.html" target="_blank">Privacy &amp; terms</a></span>
      </label>
      <div class="actions">
        <button class="btn" id="on">${c.sms_on ? 'Save' : 'Turn on texts'}</button>
        <button class="btn alt" type="button" id="off" ${c.sms_on ? '' : 'disabled'}>Turn off</button>
      </div>
      <p class="small muted" style="margin-top:10px">Status: <b>${c.sms_on ? 'Texts ON to ' + esc(c.phone) : 'Texts off'}</b></p>
    </form>
    ${landlordHtml}`;
  document.getElementById('sf').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/api/contact', { method: 'POST', body: { phone: document.getElementById('ph').value, sms_on: true, agree: document.getElementById('ag').checked } });
      toast('Text alerts on'); viewSettings();
    } catch (err) { toast(err.message); }
  };
  document.getElementById('off').onclick = async () => {
    await api('/api/contact', { method: 'POST', body: { phone: document.getElementById('ph').value, sms_on: false } });
    toast('Text alerts off'); viewSettings();
  };
  if (ME.role === 'tenant') {
    document.getElementById('copy').onclick = async () => { await navigator.clipboard.writeText(link); toast('Copied'); };
    document.getElementById('regen').onclick = async () => {
      if (!confirm('Replace the landlord link? The old one will stop working.')) return;
      await api('/api/landlord-link', { method: 'POST' }); toast('New link created'); viewSettings();
    };
  }
}

// ---------- router ----------
async function route() {
  if (!ME) {
    const r = await fetch('/api/me').then((x) => x.json()).catch(() => ({}));
    ME = r.user;
    if (r.appName) { document.getElementById('brand').textContent = r.appName; document.title = r.appName; }
  }
  renderNav();
  if (!ME) return viewLogin();
  const h = location.hash || '#/';
  try {
    let m;
    if (h === '#/new') return viewNew();
    if (h === '#/settings') return await viewSettings();
    if ((m = h.match(/^#\/i\/(\d+)/))) return await viewIssue(m[1]);
    return await viewList();
  } catch (err) { $app.innerHTML = `<p class="flag">${esc(err.message)}</p>`; }
  finally { window.scrollTo(0, 0); }
}
window.addEventListener('hashchange', route);
route();
