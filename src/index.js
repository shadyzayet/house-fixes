import { EmailMessage } from 'cloudflare:email';
import { createMimeMessage } from 'mimetext';
import { queueAlert, flushOutbox, dailyReminders, normalizePhone, plainText, smsEnabled, SMS_CONSENT_TEXT, SMS_CONFIRM_TEXT } from './sms.js';

// house-fixes: maintenance requests between tenant and landlord
// Cloudflare Worker + D1 (data) + R2 (photos/videos)

const SESSION_DAYS = 180;
const LOGIN_LINK_MINUTES = 20;
const MAX_UPLOAD_BYTES = 95 * 1024 * 1024; // Workers request limit is 100 MB on the free plan

const STATUS_LABEL = {
  open: 'Open', seen: 'Seen', scheduled: 'Scheduled', waiting: 'Waiting',
  fixed_check: 'Fixed, please check', done: 'Done', declined: 'Declined', cancelled: 'Cancelled',
};

// Who can do what, from which status
const ACTIONS = {
  propose:     { role: 'landlord', from: ['open', 'seen', 'waiting', 'scheduled'] },
  waiting:     { role: 'landlord', from: ['open', 'seen', 'scheduled'], reason: true },
  fixed:       { role: 'landlord', from: ['open', 'seen', 'scheduled', 'waiting'] },
  decline:     { role: 'landlord', from: ['open', 'seen', 'waiting'], reason: true },
  accept_time: { role: 'tenant',   from: ['open', 'seen', 'waiting', 'scheduled'] },
  reject_time: { role: 'tenant',   from: ['open', 'seen', 'waiting', 'scheduled'] },
  confirm:     { role: 'tenant',   from: ['fixed_check'] },
  reopen:      { role: 'tenant',   from: ['fixed_check', 'done', 'declined', 'cancelled'] },
  cancel:      { role: 'tenant',   from: ['open', 'seen', 'scheduled', 'waiting', 'declined'] },
  priority:    { role: 'tenant',   from: ['open', 'seen', 'scheduled', 'waiting'] },
};

// ---------- helpers ----------
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
const fail = (msg, status = 400) => json({ error: msg }, status);
const nowIso = () => new Date().toISOString();
const addMs = (ms) => new Date(Date.now() + ms).toISOString();

function randomToken(bytes = 24) {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function getCookie(req, name) {
  const c = req.headers.get('cookie') || '';
  const m = c.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}
function sessionCookie(value, url, maxAgeSec) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `sid=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}
function tenantEmails(env) {
  return (env.TENANT_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
}
function displayName(env, user) {
  if (user.role === 'landlord') return env.LANDLORD_NAME || 'Landlord';
  const names = Object.fromEntries(
    (env.TENANT_NAMES || '').split(',').map((p) => p.split(':').map((s) => s.trim())).filter((p) => p.length === 2)
  );
  return names[user.email] || user.email.split('@')[0];
}
async function readJson(req) {
  try { return await req.json(); } catch { return {}; }
}

// ---------- sessions ----------
async function createSession(env, role, email) {
  const sid = randomToken();
  await env.DB.prepare('INSERT INTO sessions (id_hash, role, email, created_at, expires_at) VALUES (?,?,?,?,?)')
    .bind(await sha256(sid), role, email, nowIso(), addMs(SESSION_DAYS * 864e5)).run();
  return sid;
}
async function currentUser(req, env) {
  const sid = getCookie(req, 'sid');
  if (!sid) return null;
  const s = await env.DB.prepare('SELECT role, email, expires_at FROM sessions WHERE id_hash = ?')
    .bind(await sha256(sid)).first();
  if (!s || s.expires_at < nowIso()) return null;
  if (s.role === 'landlord') {
    // A landlord session dies if the landlord link was replaced
    const ver = await getSetting(env, 'landlord_link_version');
    if (s.email !== `landlord-v${ver || '1'}`) return null;
  }
  return s;
}
async function getSetting(env, key) {
  const r = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return r ? r.value : null;
}
async function setSetting(env, key, value) {
  await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, value).run();
}
async function landlordToken(env) {
  let t = await getSetting(env, 'landlord_token');
  if (!t) {
    t = randomToken(18);
    await setSetting(env, 'landlord_token', t);
    await setSetting(env, 'landlord_link_version', '1');
  }
  return t;
}

// ---------- email login (Cloudflare Email Routing, same as health-log) ----------
async function sendLoginEmail(env, email, link) {
  if (!env.MAIL) return false;
  const app = env.APP_NAME || 'House Fixes';
  const msg = createMimeMessage();
  msg.setSender({ name: app, addr: env.MAIL_FROM });
  msg.setRecipient(email);
  msg.setSubject(`Sign in to ${app}`);
  msg.addMessage({
    contentType: 'text/plain',
    data: `Tap this link to sign in to ${app} (works once, for ${LOGIN_LINK_MINUTES} minutes):\n\n${link}\n\nIf you didn't ask for this, ignore this email.`,
  });
  try {
    await env.MAIL.send(new EmailMessage(env.MAIL_FROM, email, msg.asRaw()));
    return true;
  } catch (e) {
    console.error('login email failed', e);
    return false;
  }
}

// ---------- issue logic ----------
async function addEvent(env, issueId, user, type, body, name) {
  const r = await env.DB.prepare(
    'INSERT INTO events (issue_id, author_role, author_name, type, body, created_at) VALUES (?,?,?,?,?,?) RETURNING id'
  ).bind(issueId, user ? user.role : 'system', name || 'System', type, body || '', nowIso()).first();
  try {
    const issue = await env.DB.prepare('SELECT title, priority FROM issues WHERE id = ?').bind(issueId).first();
    const t = `"${issue.title}"`;
    const who = name || 'House Fixes';
    let line;
    if (type === 'created') line = `${who} reported ${issue.priority === 'urgent' ? 'an URGENT' : 'a new'} issue: ${t}`;
    else if (type === 'comment') line = body ? `${who} on ${t}: ${body.slice(0, 120)}` : `${who} added photos to ${t}`;
    else line = `${user ? who + ': ' : ''}${plainText(body).replace(/^→ /, '')} — ${t}`;
    const actorKey = user ? (user.role === 'landlord' ? 'landlord' : user.email) : null;
    await queueAlert(env, actorKey, issueId, line);
  } catch (e) { console.error('queue alert failed', e); }
  return r.id;
}

// Scheduled visits whose time window has passed without "fixed" go back to Seen
async function handleMissedAppointments(env) {
  const now = nowIso();
  const { results } = await env.DB.prepare(
    "SELECT id, sched_start, sched_end FROM issues WHERE status = 'scheduled' AND sched_end IS NOT NULL AND sched_end < ?"
  ).bind(now).all();
  for (const i of results) {
    await env.DB.prepare(
      "UPDATE issues SET status = 'seen', status_reason = 'Missed appointment', status_changed_at = ?, sched_start = NULL, sched_end = NULL WHERE id = ?"
    ).bind(now, i.id).run();
    await addEvent(env, i.id, null, 'status',
      `Missed appointment [[ts:${i.sched_start}|${i.sched_end}]] → back to Seen, needs a new time`);
  }
}

function overdueFlags(i, env) {
  const h = (iso) => (Date.now() - Date.parse(iso)) / 36e5;
  const urgentH = Number(env.URGENT_UNSEEN_HOURS || 24);
  const schedD = Number(env.UNSCHEDULED_DAYS || 7);
  const checkD = Number(env.CHECK_FIX_DAYS || 3);
  const f = [];
  if (i.priority === 'urgent' && i.status === 'open' && h(i.opened_at) > urgentH)
    f.push(`Urgent and not seen for over ${urgentH} hours`);
  if (['open', 'seen'].includes(i.status) && h(i.opened_at) > schedD * 24)
    f.push(`Not scheduled for over ${schedD} days`);
  if (i.status === 'fixed_check' && h(i.status_changed_at) > checkD * 24)
    f.push(`Marked fixed ${checkD}+ days ago — please check and confirm`);
  if (i.status_reason === 'Missed appointment' && i.status === 'seen')
    f.push('Missed appointment — needs a new time');
  return f;
}

async function setStatus(env, issueId, status, extra = {}) {
  const now = nowIso();
  const fields = { status, status_changed_at: now, ...extra };
  const keys = Object.keys(fields);
  await env.DB.prepare(`UPDATE issues SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
    .bind(...keys.map((k) => fields[k]), issueId).run();
}

async function doAction(env, user, issue, body) {
  const a = ACTIONS[body.action];
  if (!a) return fail('Unknown action');
  if (a.role !== user.role) return fail('Not allowed for you', 403);
  if (!a.from.includes(issue.status)) return fail(`Can't do that while the issue is "${STATUS_LABEL[issue.status]}"`);
  const reason = (body.reason || '').trim();
  if (a.reason && !reason) return fail('Please give a reason');
  const name = displayName(env, user);
  const id = issue.id;
  const now = nowIso();

  switch (body.action) {
    case 'propose': {
      const start = new Date(body.start), end = new Date(body.end);
      if (isNaN(start) || isNaN(end) || end <= start) return fail('Please give a valid start and end time');
      if (end < new Date()) return fail('That time is in the past');
      await env.DB.prepare("UPDATE proposals SET status = 'rejected' WHERE issue_id = ? AND status = 'pending'").bind(id).run();
      await env.DB.prepare('INSERT INTO proposals (issue_id, start_at, end_at, note, status, created_at) VALUES (?,?,?,?,?,?)')
        .bind(id, start.toISOString(), end.toISOString(), reason, 'pending', now).run();
      if (issue.status === 'open') await setStatus(env, id, 'seen', { seen_at: issue.seen_at || now, status_reason: null });
      await addEvent(env, id, user, 'proposal',
        `Proposed a repair time [[ts:${start.toISOString()}|${end.toISOString()}]]${reason ? ' — ' + reason : ''}`, name);
      break;
    }
    case 'accept_time':
    case 'reject_time': {
      const p = await env.DB.prepare("SELECT * FROM proposals WHERE issue_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1").bind(id).first();
      if (!p) return fail('There is no proposed time waiting for an answer');
      if (body.action === 'accept_time') {
        if (p.end_at < now) return fail('That time has already passed — ask for a new one');
        await env.DB.prepare("UPDATE proposals SET status = 'accepted' WHERE id = ?").bind(p.id).run();
        await setStatus(env, id, 'scheduled', { sched_start: p.start_at, sched_end: p.end_at, status_reason: null });
        await addEvent(env, id, user, 'status', `Accepted the repair time [[ts:${p.start_at}|${p.end_at}]] → Scheduled`, name);
      } else {
        await env.DB.prepare("UPDATE proposals SET status = 'rejected' WHERE id = ?").bind(p.id).run();
        await addEvent(env, id, user, 'status', `Asked for a different time${reason ? ' — ' + reason : ''}`, name);
      }
      break;
    }
    case 'waiting':
      await setStatus(env, id, 'waiting', { status_reason: reason, seen_at: issue.seen_at || now });
      await addEvent(env, id, user, 'status', `→ Waiting — ${reason}`, name);
      break;
    case 'fixed':
      await setStatus(env, id, 'fixed_check', { fixed_at: now, status_reason: null, seen_at: issue.seen_at || now });
      await addEvent(env, id, user, 'status', `→ Fixed, please check${reason ? ' — ' + reason : ''}`, name);
      break;
    case 'decline':
      await setStatus(env, id, 'declined', { status_reason: reason, seen_at: issue.seen_at || now });
      await addEvent(env, id, user, 'status', `→ Declined — ${reason}`, name);
      break;
    case 'confirm':
      await setStatus(env, id, 'done', { closed_at: now, status_reason: null });
      await addEvent(env, id, user, 'status', `Confirmed the fix → Done${reason ? ' — ' + reason : ''}`, name);
      break;
    case 'reopen':
      await setStatus(env, id, 'open', { opened_at: now, closed_at: null, status_reason: null, sched_start: null, sched_end: null });
      await env.DB.prepare("UPDATE proposals SET status = 'rejected' WHERE issue_id = ? AND status = 'pending'").bind(id).run();
      await addEvent(env, id, user, 'status', `Reopened → Open${reason ? ' — ' + reason : ''}`, name);
      break;
    case 'cancel':
      await setStatus(env, id, 'cancelled', { closed_at: now, status_reason: reason || null });
      await env.DB.prepare("UPDATE proposals SET status = 'rejected' WHERE issue_id = ? AND status = 'pending'").bind(id).run();
      await addEvent(env, id, user, 'status', `→ Cancelled${reason ? ' — ' + reason : ''}`, name);
      break;
    case 'priority': {
      if (!['urgent', 'normal', 'low'].includes(body.priority)) return fail('Bad priority');
      await env.DB.prepare('UPDATE issues SET priority = ? WHERE id = ?').bind(body.priority, id).run();
      await addEvent(env, id, user, 'status', `Changed priority to ${body.priority}`, name);
      break;
    }
  }
  return json({ ok: true });
}

// ---------- router ----------
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      // Landlord private link
      const lm = p.match(/^\/l\/([a-f0-9]+)$/);
      if (lm) {
        const t = await landlordToken(env);
        if (lm[1] !== t) return new Response('This link is no longer valid. Ask the tenant for the new one.', { status: 403 });
        const ver = (await getSetting(env, 'landlord_link_version')) || '1';
        const sid = await createSession(env, 'landlord', `landlord-v${ver}`);
        return new Response(null, { status: 302, headers: { location: '/', 'set-cookie': sessionCookie(sid, url, SESSION_DAYS * 86400) } });
      }

      // Email sign-in link
      if (p === '/auth') {
        const t = url.searchParams.get('t') || '';
        const row = await env.DB.prepare('SELECT * FROM login_tokens WHERE token_hash = ?').bind(await sha256(t)).first();
        if (!row || row.used || row.expires_at < nowIso())
          return new Response('This sign-in link has expired or was already used. Please request a new one.', { status: 400 });
        await env.DB.prepare('UPDATE login_tokens SET used = 1 WHERE token_hash = ?').bind(row.token_hash).run();
        const sid = await createSession(env, 'tenant', row.email);
        return new Response(null, { status: 302, headers: { location: '/', 'set-cookie': sessionCookie(sid, url, SESSION_DAYS * 86400) } });
      }

      if (p === '/api/login' && req.method === 'POST') {
        const { email } = await readJson(req);
        const e = (email || '').trim().toLowerCase();
        // Same answer whether or not the email is allowed, so the list of tenants isn't revealed
        const msg = { ok: true, message: 'If that email is allowed, a sign-in link is on its way.' };
        if (!tenantEmails(env).includes(e)) return json(msg);
        const t = randomToken();
        await env.DB.prepare('INSERT INTO login_tokens (token_hash, email, expires_at) VALUES (?,?,?)')
          .bind(await sha256(t), e, addMs(LOGIN_LINK_MINUTES * 6e4)).run();
        const link = `${url.origin}/auth?t=${t}`;
        if (env.DEV_MODE === '1') return json({ ...msg, devLink: link }); // local testing only
        const sent = await sendLoginEmail(env, e, link);
        if (!sent) return fail('Could not send the email. The address must be verified in Cloudflare Email Routing → Destination addresses.', 500);
        return json(msg);
      }

      // Everything below needs a signed-in user
      const user = await currentUser(req, env);
      if (p === '/api/me') {
        if (!user) return json({ user: null });
        return json({ user: { role: user.role, name: displayName(env, user) }, appName: env.APP_NAME || 'House Fixes' });
      }
      if (!p.startsWith('/api/') && !p.startsWith('/media/')) return new Response('Not found', { status: 404 });
      if (!user) return fail('Please sign in', 401);

      if (p === '/api/logout' && req.method === 'POST') {
        const sid = getCookie(req, 'sid');
        if (sid) await env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(await sha256(sid)).run();
        return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', url, 0) });
      }

      // Text alerts: my phone number and opt-in
      if (p === '/api/contact') {
        const who = user.role === 'landlord' ? 'landlord' : user.email;
        if (req.method === 'POST') {
          const b = await readJson(req);
          const before = await env.DB.prepare('SELECT phone, sms_on FROM contacts WHERE who = ?').bind(who).first();
          const phone = b.phone ? normalizePhone(b.phone) : null;
          if (b.sms_on) {
            if (!phone) return fail('Please enter a US mobile number, e.g. 650-555-1234');
            if (!b.agree) return fail('Please tick the box to agree to receive texts');
          }
          await env.DB.prepare(
            `INSERT INTO contacts (who, phone, sms_on, consent_at, consent_text, updated_at) VALUES (?,?,?,?,?,?)
             ON CONFLICT(who) DO UPDATE SET phone = excluded.phone, sms_on = excluded.sms_on,
               consent_at = COALESCE(excluded.consent_at, contacts.consent_at), consent_text = COALESCE(excluded.consent_text, contacts.consent_text), updated_at = excluded.updated_at`
          ).bind(who, phone, b.sms_on ? 1 : 0, b.sms_on ? nowIso() : null, b.sms_on ? SMS_CONSENT_TEXT : null, nowIso()).run();
          // Newly turned on (or new number): send the opt-in confirmation text
          if (b.sms_on && (!before || !before.sms_on || before.phone !== phone)) {
            await env.DB.prepare("DELETE FROM outbox WHERE who = ? AND sent_at IS NULL AND body = ?").bind(who, SMS_CONFIRM_TEXT).run();
            await env.DB.prepare('INSERT INTO outbox (who, issue_id, body, created_at) VALUES (?,?,?,?)')
              .bind(who, null, SMS_CONFIRM_TEXT, new Date(Date.now() - 5 * 60e3).toISOString()).run();
          }
        }
        const c = await env.DB.prepare('SELECT phone, sms_on FROM contacts WHERE who = ?').bind(who).first();
        return json({ phone: c?.phone || '', sms_on: !!c?.sms_on, consentText: SMS_CONSENT_TEXT, smsReady: smsEnabled(env) });
      }

      // Landlord link management (tenants only)
      if (p === '/api/landlord-link') {
        if (user.role !== 'tenant') return fail('Not allowed', 403);
        if (req.method === 'POST') {
          const ver = Number((await getSetting(env, 'landlord_link_version')) || '1') + 1;
          await setSetting(env, 'landlord_token', randomToken(18));
          await setSetting(env, 'landlord_link_version', String(ver));
        }
        return json({ link: `${url.origin}/l/${await landlordToken(env)}` });
      }

      // Media download
      const mm = p.match(/^\/media\/(\d+)$/);
      if (mm) {
        const m = await env.DB.prepare('SELECT * FROM media WHERE id = ?').bind(mm[1]).first();
        if (!m) return new Response('Not found', { status: 404 });
        const range = req.headers.get('range');
        const obj = await env.MEDIA.get(m.r2_key, range ? { range: req.headers } : undefined);
        if (!obj) return new Response('Not found', { status: 404 });
        const h = new Headers({ 'content-type': m.content_type, 'cache-control': 'private, max-age=86400', 'accept-ranges': 'bytes' });
        if (range && obj.range) {
          const start = obj.range.offset ?? 0;
          const len = obj.range.length ?? (m.size - start);
          h.set('content-range', `bytes ${start}-${start + len - 1}/${m.size}`);
          h.set('content-length', String(len));
          return new Response(obj.body, { status: 206, headers: h });
        }
        h.set('content-length', String(m.size));
        return new Response(obj.body, { headers: h });
      }

      await handleMissedAppointments(env);

      // List / create issues
      if (p === '/api/issues') {
        if (req.method === 'GET') {
          const { results } = await env.DB.prepare('SELECT * FROM issues ORDER BY id DESC').all();
          const counts = await env.DB.prepare(
            "SELECT issue_id, COUNT(*) n FROM proposals WHERE status = 'pending' GROUP BY issue_id").all();
          const pending = Object.fromEntries(counts.results.map((r) => [r.issue_id, r.n]));
          return json({
            issues: results.map((i) => ({ ...i, label: STATUS_LABEL[i.status], flags: overdueFlags(i, env), pendingTime: !!pending[i.id] })),
          });
        }
        if (req.method === 'POST') {
          if (user.role !== 'tenant') return fail('Only tenants can report issues', 403);
          const b = await readJson(req);
          const title = (b.title || '').trim();
          if (!title) return fail('Please add a title');
          const pr = ['urgent', 'normal', 'low'].includes(b.priority) ? b.priority : 'normal';
          const now = nowIso();
          const r = await env.DB.prepare(
            "INSERT INTO issues (title, description, priority, status, created_by, created_at, opened_at, status_changed_at) VALUES (?,?,?,'open',?,?,?,?) RETURNING id"
          ).bind(title, (b.description || '').trim(), pr, user.email, now, now, now).first();
          await addEvent(env, r.id, user, 'created', 'Reported the issue', displayName(env, user));
          return json({ id: r.id });
        }
      }

      const im = p.match(/^\/api\/issues\/(\d+)(\/[a-z]+)?$/);
      if (im) {
        const id = Number(im[1]);
        const sub = im[2] || '';
        let issue = await env.DB.prepare('SELECT * FROM issues WHERE id = ?').bind(id).first();
        if (!issue) return fail('Issue not found', 404);

        if (sub === '' && req.method === 'GET') {
          // Landlord opening an Open issue marks it Seen automatically
          if (user.role === 'landlord' && issue.status === 'open') {
            await setStatus(env, id, 'seen', { seen_at: nowIso() });
            await addEvent(env, id, user, 'status', '→ Seen', displayName(env, user));
            issue = await env.DB.prepare('SELECT * FROM issues WHERE id = ?').bind(id).first();
          }
          const [ev, md, pr] = await Promise.all([
            env.DB.prepare('SELECT * FROM events WHERE issue_id = ? ORDER BY id').bind(id).all(),
            env.DB.prepare('SELECT id, event_id, content_type, filename, size, uploaded_by, created_at FROM media WHERE issue_id = ? ORDER BY id').bind(id).all(),
            env.DB.prepare("SELECT * FROM proposals WHERE issue_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1").bind(id).all(),
          ]);
          const actions = Object.entries(ACTIONS)
            .filter(([, a]) => a.role === user.role && a.from.includes(issue.status))
            .map(([k]) => k)
            .filter((k) => !['accept_time', 'reject_time'].includes(k) || pr.results.length);
          return json({
            issue: { ...issue, label: STATUS_LABEL[issue.status], flags: overdueFlags(issue, env) },
            events: ev.results, media: md.results, proposal: pr.results[0] || null, actions,
          });
        }

        if (sub === '/comments' && req.method === 'POST') {
          const b = await readJson(req);
          const text = (b.body || '').trim();
          if (!text && !b.withMedia) return fail('Write something first');
          const eid = await addEvent(env, id, user, 'comment', text, displayName(env, user));
          return json({ eventId: eid });
        }

        if (sub === '/action' && req.method === 'POST') {
          return doAction(env, user, issue, await readJson(req));
        }

        if (sub === '/media' && req.method === 'POST') {
          const type = (req.headers.get('content-type') || '').split(';')[0];
          if (!/^(image|video)\//.test(type)) return fail('Only photos and videos can be uploaded');
          const size = Number(req.headers.get('content-length') || 0);
          if (size > MAX_UPLOAD_BYTES) return fail('File too big (max 95 MB). Try a shorter video.', 413);
          const eventId = url.searchParams.get('event') ? Number(url.searchParams.get('event')) : null;
          const filename = decodeURIComponent(req.headers.get('x-filename') || 'file').slice(0, 200);
          const key = `issues/${id}/${Date.now()}-${randomToken(6)}`;
          const obj = await env.MEDIA.put(key, req.body, { httpMetadata: { contentType: type } });
          await env.DB.prepare(
            'INSERT INTO media (issue_id, event_id, r2_key, content_type, size, filename, uploaded_by, created_at) VALUES (?,?,?,?,?,?,?,?)'
          ).bind(id, eventId, key, type, obj.size, filename, displayName(env, user), nowIso()).run();
          return json({ ok: true });
        }
      }

      return fail('Not found', 404);
    } catch (e) {
      console.error(e);
      return fail('Something went wrong: ' + e.message, 500);
    }
  },

  async scheduled(event, env, ctx) {
    await handleMissedAppointments(env);
    if (event.cron === env.DAILY_REMINDER_CRON) await dailyReminders(env, overdueFlags);
    await flushOutbox(env);
  },
};
