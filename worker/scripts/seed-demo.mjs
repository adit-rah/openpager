#!/usr/bin/env node
// Seeds an OpenPager server with realistic demo data: monitors, alerts in every state and severity,
// notes, a maintenance window and an integration key. For local UI work, screenshots and App Review.
//
//   node scripts/seed-demo.mjs --url http://localhost:8787 --token <API_TOKEN>
//
// Don't run it against a server you use for real paging: it creates alerts (and pages registered devices).

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : (process.env[`OPENPAGER_${name.toUpperCase()}`] ?? def);
};
const base = (arg("url", "http://localhost:8787") ?? "").replace(/\/+$/, "");
const token = arg("token");
if (!token) {
  console.error("Usage: node scripts/seed-demo.mjs --url <server> --token <API_TOKEN>");
  process.exit(1);
}

async function api(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(data)}`);
  return data;
}

const alert = async (a) => (await api("POST", "/v1/alerts", a)).results[0].alert_id;

console.log(`Seeding ${base} …`);

// Monitors
await api("POST", "/v1/monitors", {
  name: "Marketing site",
  type: "http",
  service: "web",
  severity: "high",
  config: { url: "https://example.com/", keyword: "Example Domain" },
});
await api("POST", "/v1/monitors", {
  name: "Status endpoint (expects 503)",
  type: "http",
  service: "api",
  severity: "critical",
  failure_threshold: 1,
  config: { url: "https://httpbin.org/status/503", expected_status: "2xx" },
});
const hb = await api("POST", "/v1/monitors", {
  name: "Nightly backup",
  type: "heartbeat",
  service: "db",
  severity: "high",
  interval_seconds: 86400,
  config: { grace_seconds: 1800 },
});
await fetch(hb.monitor.heartbeat_url);
await api("POST", "/v1/monitors", {
  name: "API Worker error rate",
  type: "cf_worker",
  service: "api",
  severity: "critical",
  config: { script_name: "api", metric: "error_rate", comparator: ">", threshold: 5, window_minutes: 10 },
});

// Alerts in every state
const db = await alert({
  dedup_key: "demo-db",
  title: "Primary database unreachable",
  body: "Connection refused from api-worker (3 regions). Failover has not triggered.",
  severity: "critical",
  service: "payments",
  source: "demo",
  links: [
    { label: "Dashboard", url: "https://example.com/dash" },
    { label: "Runbook", url: "https://example.com/runbook" },
  ],
  details: { region: "us-east", error: "ECONNREFUSED", replicas_healthy: 0 },
});
await alert({ dedup_key: "demo-db", title: "Primary database unreachable", body: "Still failing (attempt 2).", severity: "critical", service: "payments", source: "demo" });
await alert({
  dedup_key: "demo-latency",
  title: "Checkout p99 latency above 2s",
  body: "p99 = 2.8s over the last 10 minutes",
  severity: "high",
  service: "checkout",
  source: "grafana",
});
const queue = await alert({
  dedup_key: "demo-queue",
  title: "Ingest queue backlog > 10k",
  body: "Backlog 14,212 messages and growing",
  severity: "warning",
  service: "ingest",
  source: "demo",
});
await api("POST", `/v1/alerts/${queue}/acknowledge`);
await api("POST", `/v1/alerts/${queue}/notes`, { message: "Scaling consumers to 8, watching." });
const cert = await alert({
  dedup_key: "demo-cert",
  title: "TLS certificate expires in 7 days",
  body: "api.example.com — renew before Dec 7",
  severity: "info",
  service: "web",
  source: "cloudflare",
});
await api("POST", `/v1/alerts/${cert}/snooze`, { minutes: 240 });
const old = await alert({
  dedup_key: "demo-old",
  title: "Elevated 5xx rate on example.com",
  body: "5xx rate 7.2% over 5 minutes",
  severity: "high",
  service: "web",
  source: "cloudflare",
});
await api("POST", `/v1/alerts/${old}/acknowledge`);
await api("POST", `/v1/alerts/${old}/notes`, { message: "Bad deploy, rolled back." });
await api("POST", `/v1/alerts/${old}/resolve`, { note: "Rollback complete" });
await api("POST", `/v1/alerts/${db}/notes`, { message: "Paging DBA on call." });

await api("POST", "/v1/silences", { comment: "Weekly maintenance", duration_minutes: 120, matcher: { service: "reports" } });
const key = await api("POST", "/v1/integration-keys", { name: "Cloudflare", default_severity: "high" });

console.log("✅ Seeded: 4 monitors, 5 alerts (triggered, acknowledged, snoozed, resolved), 1 maintenance window, 1 integration key");
console.log(`   Integration key (demo): ${key.secret}`);
