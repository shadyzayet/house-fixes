# House Fixes

Maintenance requests between tenant and landlord.
Runs on Cloudflare Workers + D1 (data) + R2 (photos and videos).

## How a request moves

```
Open → Seen → Scheduled → Fixed, please check → Done
```

| Status | Set by | How |
|---|---|---|
| Open | Tenant | Reports an issue (photos/videos, priority) |
| Seen | Automatic | First time the landlord opens the issue |
| Scheduled | Tenant | Accepts a repair time the landlord proposed |
| Waiting | Landlord | Pauses with a reason (parts, contractor) |
| Fixed, please check | Landlord | Marks the work done |
| Done | Tenant | Confirms it's really fixed (only tenants can close) |
| Declined | Landlord | Says not their responsibility (reason required) |
| Cancelled | Tenant | Withdraws the issue |

- **Reopen**: the tenant can send Fixed / Done / Declined / Cancelled back to Open.
- **Missed appointment**: if a Scheduled visit's time passes without "fixed", it goes back to Seen and is flagged.
- **Overdue flags**: urgent not seen in 24 h, not scheduled in 7 days, fixed but not checked in 3 days.
  Change the numbers in `wrangler.toml`.

## Who signs in how

- **Tenants** (emails listed in `TENANT_EMAILS`): enter email, get a one-time sign-in link, stay signed in 180 days.
- **Landlord**: opens the private link from the "Landlord link" page. No account.
  "Replace link" kills the old link and signs the landlord out.

## Setup (already done)

- D1 database `house-fixes` (ID in `wrangler.toml`), tables from `schema.sql`
- R2 bucket `house-fixes-media`
- Deploys automatically from GitHub (`main` branch) through Cloudflare Workers Builds
- Sign-in emails go out through Cloudflare Email Routing from `login@mail.keaneyphotos.com`, the same way health-log sends alerts

### Adding a tenant (e.g. spouse)
1. Cloudflare dashboard → keaneyphotos.com → Email → Email Routing → Destination addresses → Add the email. They click the verification link Cloudflare sends.
2. Add the email to `TENANT_EMAILS` (and a name in `TENANT_NAMES`) in `wrangler.toml`, then push.

## Try it on your computer first

```bash
npm install
npm run db:init:local
npx wrangler dev --var DEV_MODE:1
```

With `DEV_MODE` on (locally there is no email service), the sign-in link shows on screen instead of being emailed.
Never set `DEV_MODE` on the live app.

## Limits in this version
- Photos and videos up to 95 MB each (Cloudflare's free-plan upload limit is 100 MB).
- iPhone HEVC videos (.mov) play on iPhone/Mac but may not play on some Android phones or Windows browsers.

## Text alerts (SMS)
- Each person turns texts on in Settings (tenants) or Text alerts (landlord): mobile number + consent checkbox.
- Every action queues a line for everyone else who opted in. A cron job every 5 minutes sends one combined text per person
  (it waits 2 minutes after the latest update so bursts become one text).
- Daily 9 AM (Pacific) reminder when any issue is overdue.
- Until Twilio is set up, nothing is sent (queued lines are marked `skipped-sms-not-configured`).
- To switch on: add `TWILIO_FROM` to `[vars]` in wrangler.toml, and add secrets `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`
  in Cloudflare → Workers → house-fixes → Settings → Variables and Secrets.
- Privacy & SMS terms page (needed for carrier approval): `/privacy.html`

## Coming next
- PDF export of the full history
- Automatic backups of database + all media
