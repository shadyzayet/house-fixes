// SMS alerts through Twilio.
// Events are queued in the "outbox" table; a cron job every 5 minutes sends them,
// combining several updates for the same person into one text.

const TZ = 'America/Los_Angeles';
const BATCH_WAIT_MS = 2 * 60 * 1000; // wait 2 min after the newest update so quick bursts become one text

export const SMS_CONFIRM_TEXT =
  "You're signed up for House Fixes maintenance alerts for your rental home. Up to about 10 msgs/week. Msg & data rates may apply. Reply HELP for help, STOP to opt out.";

export const SMS_CONSENT_TEXT =
  'I agree to receive text alerts from House Fixes about maintenance requests for our rental home ' +
  '(new issues, comments, repair times, status changes, reminders). Up to about 10 messages a week. ' +
  'Msg & data rates may apply. Reply STOP to opt out, HELP for help.';

const nowIso = () => new Date().toISOString();

export function smsEnabled(env) {
  return !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM);
}

// US numbers only: "(669) 300-8922" -> "+16693008922"
export function normalizePhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10) return '+1' + d;
  if (d.length === 11 && d.startsWith('1')) return '+' + d;
  return null;
}

function fmtTime(iso) {
  return new Date(iso).toLocaleString('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
export function plainText(body) {
  return String(body || '').replace(/\[\[ts:([^|\]]+)\|([^\]]+)\]\]/g, (_, a, b) => `${fmtTime(a)}–${new Date(b).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' })}`);
}

// Everyone who should hear about an action, except the person who did it.
async function recipients(env, actorKey) {
  const tenants = (env.TENANT_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  return [...tenants, 'landlord'].filter((k) => k !== actorKey);
}

export async function queueAlert(env, actorKey, issueId, line) {
  if (!line) return;
  const now = nowIso();
  for (const who of await recipients(env, actorKey)) {
    const c = await env.DB.prepare('SELECT sms_on FROM contacts WHERE who = ?').bind(who).first();
    if (!c || !c.sms_on) continue;
    await env.DB.prepare('INSERT INTO outbox (who, issue_id, body, created_at) VALUES (?,?,?,?)')
      .bind(who, issueId, line, now).run();
  }
}

async function twilioSend(env, to, body) {
  const r = await fetch(`${env.TWILIO_API_BASE || 'https://api.twilio.com'}/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: 'POST',
    headers: {
      authorization: 'Basic ' + btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`),
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: to, From: env.TWILIO_FROM, Body: body }),
  });
  if (!r.ok) throw new Error(`Twilio ${r.status}: ${(await r.text()).slice(0, 300)}`);
}

// Cron: send queued alerts, one combined text per person
export async function flushOutbox(env) {
  const site = env.SITE_URL || '';
  const { results } = await env.DB.prepare(
    'SELECT o.*, c.phone, c.sms_on FROM outbox o LEFT JOIN contacts c ON c.who = o.who WHERE o.sent_at IS NULL ORDER BY o.id'
  ).all();
  const byWho = {};
  for (const r of results) (byWho[r.who] ||= []).push(r);

  for (const [who, rows] of Object.entries(byWho)) {
    const newest = Math.max(...rows.map((r) => Date.parse(r.created_at)));
    if (Date.now() - newest < BATCH_WAIT_MS) continue; // more may be coming
    const ids = rows.map((r) => r.id);
    const mark = (status) => env.DB.prepare(
      `UPDATE outbox SET sent_at = ?, status = ? WHERE id IN (${ids.map(() => '?').join(',')})`
    ).bind(nowIso(), status, ...ids).run();

    if (!rows[0].sms_on || !rows[0].phone) { await mark('skipped-opted-out'); continue; }
    if (!smsEnabled(env)) { await mark('skipped-sms-not-configured'); continue; }

    const confirm = rows.find((r) => r.body === SMS_CONFIRM_TEXT);
    if (confirm) {
      if (!smsEnabled(env)) { await mark('skipped-sms-not-configured'); continue; }
      try { await twilioSend(env, rows[0].phone, SMS_CONFIRM_TEXT); await mark('sent'); } catch (e) { console.error('sms failed', e.message); }
      continue;
    }
    const lines = rows.slice(0, 4).map((r) => '• ' + r.body);
    if (rows.length > 4) lines.push(`• …and ${rows.length - 4} more`);
    const issueIds = [...new Set(rows.map((r) => r.issue_id).filter(Boolean))];
    const link = issueIds.length === 1 ? `${site}/#/i/${issueIds[0]}` : `${site}/`;
    // Keep to plain GSM characters: one fancy character (•, —, emoji) makes every part of the text cost ~2x more
    const gsm = (t) => t.replace(/[•]/g, '-').replace(/[—–]/g, '-').replace(/…/g, '...').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/→ ?/g, '');
    const text = gsm(`House Fixes:\n${lines.join('\n')}\n${link}`).slice(0, 560) + '\nReply STOP to opt out.';
    try {
      await twilioSend(env, rows[0].phone, text);
      await mark('sent');
    } catch (e) {
      console.error('sms failed', who, e.message);
      // leave unsent for a retry, but give up after 6 hours
      if (Date.now() - newest > 6 * 3600e3) await mark('failed');
    }
  }
}

// Daily reminder about overdue issues (uses the same flags the app shows)
export async function dailyReminders(env, overdueFlags) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM issues WHERE status NOT IN ('done','cancelled')"
  ).all();
  const lines = [];
  for (const i of results) {
    const f = overdueFlags(i, env);
    if (f.length) lines.push(`#${i.id} ${i.title}: ${f[0]}`);
  }
  if (!lines.length) return;
  const text = `Reminder — ${lines.length} issue${lines.length > 1 ? 's need' : ' needs'} attention: ` + lines.slice(0, 3).join('; ');
  await queueAlert(env, null, null, text);
}
