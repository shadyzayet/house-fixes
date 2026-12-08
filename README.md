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

## Setup (one time)

You need Node.js 18+ and your Cloudflare account.

```bash
npm install
npx wrangler login

# 1. Database
npx wrangler d1 create house-fixes
#    -> copy the database_id it prints into wrangler.toml
npm run db:init

# 2. Photo/video storage
npx wrangler r2 bucket create house-fixes-media

# 3. Edit wrangler.toml [vars]
#    TENANT_EMAILS = "you@..., spouse@..."
#    TENANT_NAMES  = "you@...:Shady,spouse@...:Name"
#    MAIL_FROM     = "House Fixes <login@your-domain.com>"

# 4. Email for sign-in links (Resend, free tier)
#    - sign up at resend.com, add and verify your domain (DNS records)
#    - create an API key, then:
npx wrangler secret put RESEND_API_KEY

# 5. Deploy
npm run deploy
```

Open the `*.workers.dev` URL it prints (or add a custom domain in the Cloudflare dashboard),
sign in, go to **Landlord link**, and text it to your landlord.

### Deploy from GitHub instead
Push this folder to a new GitHub repo, then in Cloudflare: Workers & Pages → Create → Import a repository.
Keep the same `wrangler.toml`. Set `RESEND_API_KEY` under the Worker's Settings → Variables and Secrets.

## Try it on your computer first

```bash
npm install
npm run db:init:local
npx wrangler dev --var DEV_MODE:1
```

With `DEV_MODE` on and no Resend key, the sign-in link shows on screen instead of being emailed.
Never set `DEV_MODE` on the live app.

## Limits in this version
- Photos and videos up to 95 MB each (Cloudflare's free-plan upload limit is 100 MB).
- iPhone HEVC videos (.mov) play on iPhone/Mac but may not play on some Android phones or Windows browsers.

## Coming next
- SMS alerts through Twilio (after carrier registration is approved)
- PDF export of the full history
- Automatic backups of database + all media
