/**
 * Automates Cloudflare Zero Trust (Access) setup for your Worker.
 *
 * Usage:
 *   CF_ACCOUNT_ID=xxx \
 *   CF_API_TOKEN=xxx \
 *   WORKER_DOMAIN=tambeur-auto-orderer-worker.yourname.workers.dev \
 *   ALLOWED_EMAIL=you@company.com \
 *   node scripts/setup-access.mjs
 *
 * Required API Token permission:
 *   Account -> Access: Apps and Policies -> Edit
 */

const { CF_ACCOUNT_ID, CF_API_TOKEN, WORKER_DOMAIN, ALLOWED_EMAIL } = process.env;

if (!CF_ACCOUNT_ID || !CF_API_TOKEN || !WORKER_DOMAIN || !ALLOWED_EMAIL) {
  console.error(
    "Missing required env vars: CF_ACCOUNT_ID, CF_API_TOKEN, WORKER_DOMAIN, ALLOWED_EMAIL"
  );
  process.exit(1);
}

const headers = {
  Authorization: `Bearer ${CF_API_TOKEN}`,
  "Content-Type": "application/json",
};

async function main() {
  // 1. Create Self-Hosted Access Application
  const appRes = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/access/apps`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Tambeur Auto Orderer",
        domain: WORKER_DOMAIN.replace(/^https?:\/\//, "").replace(/\/$/, ""),
        type: "self_hosted",
        session_duration: "24h",
      }),
    }
  );
  const appData = await appRes.json();
  if (!appData.success) {
    throw new Error(`Create Access App failed: ${JSON.stringify(appData.errors)}`);
  }

  const appId = appData.result.id;
  console.log(`✅ Created Access App (${appId}) for ${WORKER_DOMAIN}`);

  // 2. Attach Allow Policy (Cloudflare Access is deny-by-default)
  const emails = ALLOWED_EMAIL.split(",")
    .map((e) => e.trim())
    .filter(Boolean);

  const polRes = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/access/apps/${appId}/policies`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Allow Authorized Users",
        decision: "allow",
        include: emails.map((email) => ({ email: { email } })),
      }),
    }
  );
  const polData = await polRes.json();
  if (!polData.success) {
    throw new Error(`Create Access Policy failed: ${JSON.stringify(polData.errors)}`);
  }

  console.log(`✅ Access restricted to: ${emails.join(", ")}`);
  console.log("ℹ️  Cron Triggers continue to run normally without being blocked by Access.");
}

main().catch((err) => {
  console.error("❌ Error:", err.message);
  process.exit(1);
});
