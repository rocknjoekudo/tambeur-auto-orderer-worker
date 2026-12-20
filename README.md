# 🥪 Tambeur Auto Orderer

Schedule fresh sandwich orders on `tambeurservice.be` at your chosen time on weekdays—hosted 100% on Cloudflare's free tier.

## Features
- **Live Menu Sync:** Fetches all categories and products directly from `tambeurservice.be`.
- **Multi-Section Ordering:** Supports Broodjes (bread & club options), Burgers (sauce), Meetingschotels (date/time/persons), and all other sections (Triangles, Sandwino's, Wraps, Schotels, Desserts).
- **Scheduled Orders & Revoke:** Queue orders for specific dates/times (Brussels time, before the 11:25 cutoff) and revoke any pending order before it triggers.
- **Encrypted Credentials:** Your `tambeurservice.be` login is encrypted with AES-GCM before being stored in Cloudflare KV.
- **Microsoft Teams / Discord / Slack Alerts:** Sends a confirmation or error notification when an order runs, with a built-in **Test Webhook** button.

---

## Option 1: One-Click Deploy (Recommended)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/rocknjoekudo/tambeur-auto-orderer-worker)

Clicking the button automatically:
1. Clones the repo into your GitHub account.
2. Prompts you to set the required `ENCRYPTION_KEY` secret (any long random passphrase).
3. Provisions the `ORDERS_KV` namespace.
4. Configures the weekday Cron Trigger (`*/5 6-11 * * 1-5`).
5. Deploys the Worker.

---

## Option 2: CLI Deploy (Wrangler)

```bash
npm install
npx wrangler login

# 1. Copy .dev.vars.example to .dev.vars and set a strong ENCRYPTION_KEY
cp .dev.vars.example .dev.vars

# 2. First deploy (uploads ENCRYPTION_KEY, provisions ORDERS_KV, and configures the Cron Trigger)
npx wrangler deploy --secrets-file .dev.vars

# Subsequent deploys (once ENCRYPTION_KEY is already set on Cloudflare)
npm run deploy
```

*(You can also rotate `ENCRYPTION_KEY` later at any time with `npx wrangler secret put ENCRYPTION_KEY`.)*

### Local Development

```bash
cp .dev.vars.example .dev.vars
# Edit .dev.vars and set a strong ENCRYPTION_KEY
npm run dev
```

---

## Lock Down Access (Cloudflare Zero Trust / ZTNA)

Because your Worker URL is public, restrict it to your own Microsoft/Google email using Cloudflare Access (free for up to 50 users).

### Automated via API Script
Create a Cloudflare API Token with **Account → Access: Apps and Policies → Edit** permission, then run:

```bash
CF_ACCOUNT_ID=your_account_id \
CF_API_TOKEN=your_api_token \
WORKER_DOMAIN=tambeur-auto-orderer-worker.yourname.workers.dev \
ALLOWED_EMAIL=you@company.com \
npm run setup-access
```

*(You can pass multiple comma-separated emails in `ALLOWED_EMAIL`. Cloudflare Access is deny-by-default, so no separate deny rule is needed.)*

### Manual via Dashboard
1. Go to **Zero Trust → Access controls → Applications → Add an application → Self-hosted**.
2. Set the hostname to your `*.workers.dev` URL.
3. Create an **Allow** policy with **Emails** matching your email address.

---

## First-Time Usage
1. Open your Worker URL.
2. Under **Credentials & Alerts**, enter your `tambeurservice.be` username/password (and optional Microsoft Teams Workflow webhook URL) and click **Save Settings**.
3. Click **🔔 Test Webhook** to verify alerts.
4. Click **↻ Refresh Live Menu** to load the live menu, build your order, and schedule it.

---

## Updating to the Latest Version

Your `ENCRYPTION_KEY` secret and `ORDERS_KV` data (credentials, cached menu, and scheduled orders) live in Cloudflare, so pulling upstream code updates will not erase them.

### Automatic / 1-Click Update (GitHub Actions)
Repositories created via the **Deploy to Cloudflare** button automatically include the **Sync from Upstream** workflow:
- **Automatic:** Runs every Monday at 06:00 UTC and pushes upstream updates to `main`, which triggers Cloudflare Workers Builds to redeploy automatically.
- **Manual (any time):** Open your repo on GitHub → **Actions → Sync from Upstream → Run workflow**.

> **Note:** On newly cloned repositories, GitHub may require you to click **"I understand my workflows, go ahead and enable them"** once on the **Actions** tab before scheduled runs activate.

### Manual Update (Git CLI)
```bash
# One-time setup
git remote add upstream https://github.com/rocknjoekudo/tambeur-auto-orderer-worker.git

# Pull upstream updates (--allow-unrelated-histories is only needed on the first merge for Deploy-button repos)
git fetch upstream
git merge upstream/main --allow-unrelated-histories

# Push to trigger Cloudflare Workers Builds (or run `npm run deploy` if using Wrangler CLI)
git push origin main
```
