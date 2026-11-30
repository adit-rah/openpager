#!/usr/bin/env node
// Deploys your OpenPager server. Non-interactive and idempotent — safe for agents and CI.
//
//   cd worker && npm ci && npm run setup
//
// Reads openpager.config.json (or OPENPAGER_* env vars), finds/creates D1, writes
// wrangler.local.jsonc, migrates, deploys, and sets any missing secrets.
//
// Flags:
//   --rotate-api-token   generate a new API_TOKEN even if one is set (signs the app out)
//   --update-secrets     re-upload APNs secrets (direct mode) even if already set
//
// Cloudflare auth: `npx wrangler login`, or CLOUDFLARE_API_TOKEN (+ CLOUDFLARE_ACCOUNT_ID) in the env.
// Optional: OPENPAGER_CF_API_TOKEN – token with Account Analytics:Read, stored as CF_API_TOKEN.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_PATH, ROOT, loadConfig, validate, writeWranglerLocal } from "../../scripts/configure.mjs";
import { LOCAL, ensureD1, existingSecrets, putSecret, step, wrangler } from "../../scripts/lib/deploy.mjs";

process.chdir(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const args = new Set(process.argv.slice(2));

let cfg = loadConfig();
const problems = validate(cfg, ["worker"]);
if (problems.length) {
  console.error(`Config problems (${CONFIG_PATH}):\n  - ${problems.join("\n  - ")}`);
  console.error("\nCopy openpager.config.example.json to openpager.config.json and fill it in.");
  process.exit(1);
}
const direct = cfg.server.push_mode === "direct";
console.log(`Push mode: ${direct ? "direct (your APNs key)" : `relay (${cfg.server.relay_url})`}`);

step("Checking Cloudflare auth");
wrangler(["whoami"]);

if (!cfg.server.d1_database_id) cfg = ensureD1(cfg.server.d1_database_name, "server.d1_database_id");

step("Writing wrangler.local.jsonc");
console.log(writeWranglerLocal(cfg, "worker"));

step("Applying migrations");
wrangler(["d1", "migrations", "apply", "DB", "--remote", "-c", LOCAL]);
step("Deploying");
wrangler(["deploy", "-c", LOCAL]);

step("Secrets");
const existing = existingSecrets();
let newToken = null;
if (!existing.has("API_TOKEN") || args.has("--rotate-api-token")) {
  newToken = randomBytes(32).toString("hex");
  putSecret("API_TOKEN", newToken);
}
if (direct) {
  const update = args.has("--update-secrets");
  if (!existing.has("APNS_PRIVATE_KEY") || update) putSecret("APNS_PRIVATE_KEY", readFileSync(resolve(ROOT, cfg.apple.apns_key_path), "utf8"));
  if (!existing.has("APNS_KEY_ID") || update) putSecret("APNS_KEY_ID", cfg.apple.apns_key_id);
  if (!existing.has("APNS_TEAM_ID") || update) putSecret("APNS_TEAM_ID", cfg.apple.team_id);
}
if (process.env.OPENPAGER_CF_API_TOKEN) putSecret("CF_API_TOKEN", process.env.OPENPAGER_CF_API_TOKEN);

console.log("\n✅ OpenPager server deployed.");
if (newToken) {
  console.log(`\n🔑 API_TOKEN — enter this in the iOS app. It is not stored anywhere else and won't be shown again:\n\n   ${newToken}\n`);
  const server = cfg.server.custom_domain ? `https://${cfg.server.custom_domain}` : "https://<your-worker-url>";
  console.log(`📱 Or open this link on your iPhone (AirDrop/Notes/Messages to yourself) to set up the app in one tap:\n\n   openpager://connect?url=${encodeURIComponent(server)}&token=${newToken}\n`);
} else {
  console.log("API_TOKEN already set (use --rotate-api-token to replace it).");
}
