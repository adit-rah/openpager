#!/usr/bin/env node
// Deploys an OpenPager Relay. Only needed if you PUBLISH an iOS build (e.g. to the App Store or
// TestFlight) that other people's self-hosted servers push to. Non-interactive and idempotent.
//
//   cd relay && npm ci && npm run setup
//
// Uses the `apple` and `relay` sections of openpager.config.json. Flag --update-secrets re-uploads
// the APNs key.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_PATH, ROOT, loadConfig, validate, writeWranglerLocal } from "../../scripts/configure.mjs";
import { LOCAL, ensureD1, existingSecrets, putSecret, step, wrangler } from "../../scripts/lib/deploy.mjs";

process.chdir(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const update = process.argv.includes("--update-secrets");

let cfg = loadConfig();
const problems = validate(cfg, ["relay"]);
if (problems.length) {
  console.error(`Config problems (${CONFIG_PATH}):\n  - ${problems.join("\n  - ")}`);
  process.exit(1);
}

step("Checking Cloudflare auth");
wrangler(["whoami"]);

if (!cfg.relay.d1_database_id) cfg = ensureD1(cfg.relay.d1_database_name, "relay.d1_database_id");

step("Writing wrangler.local.jsonc");
console.log(writeWranglerLocal(cfg, "relay"));

step("Applying migrations");
wrangler(["d1", "migrations", "apply", "DB", "--remote", "-c", LOCAL]);
step("Deploying");
wrangler(["deploy", "-c", LOCAL]);

step("Secrets");
const existing = existingSecrets();
if (!existing.has("APNS_PRIVATE_KEY") || update) putSecret("APNS_PRIVATE_KEY", readFileSync(resolve(ROOT, cfg.apple.apns_key_path), "utf8"));
if (!existing.has("APNS_KEY_ID") || update) putSecret("APNS_KEY_ID", cfg.apple.apns_key_id);
if (!existing.has("APNS_TEAM_ID") || update) putSecret("APNS_TEAM_ID", cfg.apple.team_id);

console.log(`
✅ Relay deployed for ${cfg.apple.bundle_id}.
   Check it: curl https://<relay-url>/health   (should show "ok": true)
   Publish the relay URL alongside your app build — self-hosters put it in server.relay_url.
`);
