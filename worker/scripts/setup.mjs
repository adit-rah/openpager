#!/usr/bin/env node
// Non-interactive, idempotent deploy driven by openpager.config.json (or OPENPAGER_* env vars).
// Safe for agents and CI. Re-run it any time.
//
//   cd worker && npm ci && npm run setup
//
// Steps: validate config → find/create D1 → write wrangler.local.jsonc + Local.xcconfig →
//        migrate → deploy → set any missing secrets.
//
// Flags:
//   --rotate-api-token   generate a new API_TOKEN even if one is set (signs out the app)
//   --update-secrets     re-upload APNs secrets even if already set
//
// Cloudflare auth: `npx wrangler login`, or CLOUDFLARE_API_TOKEN (+ CLOUDFLARE_ACCOUNT_ID) in the env.
// Optional: OPENPAGER_CF_API_TOKEN – token with Account Analytics:Read, stored as CF_API_TOKEN.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_PATH,
  ROOT,
  loadConfig,
  saveConfigValue,
  validate,
  writeWranglerLocal,
  writeXcconfig,
} from "../../scripts/configure.mjs";

process.chdir(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const LOCAL = "wrangler.local.jsonc";
const args = new Set(process.argv.slice(2));

function wrangler(argv, { input, capture = false } = {}) {
  const r = spawnSync("npx", ["wrangler", ...argv], {
    input,
    stdio: [input !== undefined ? "pipe" : "inherit", capture ? "pipe" : "inherit", "inherit"],
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (r.status !== 0) {
    if (capture && r.stdout) process.stdout.write(r.stdout);
    throw new Error(`wrangler ${argv.join(" ")} failed`);
  }
  return r.stdout ?? "";
}

function step(msg) {
  console.log(`\n▶ ${msg}`);
}

// 1. Config
let cfg = loadConfig();
const problems = validate(cfg, ["ios", "worker"]);
if (problems.length) {
  console.error(`Config problems (${CONFIG_PATH}):\n  - ${problems.join("\n  - ")}`);
  console.error("\nCopy openpager.config.example.json to openpager.config.json and fill it in.");
  process.exit(1);
}

step("Checking Cloudflare auth");
wrangler(["whoami"]);

// 2. D1
if (!cfg.cloudflare.d1_database_id) {
  step(`Finding or creating D1 database "${cfg.cloudflare.d1_database_name}"`);
  const list = JSON.parse(wrangler(["d1", "list", "--json"], { capture: true }) || "[]");
  let id = list.find((d) => d.name === cfg.cloudflare.d1_database_name)?.uuid;
  if (!id) {
    const out = wrangler(["d1", "create", cfg.cloudflare.d1_database_name], { capture: true });
    id = /database_id["']?\s*[:=]\s*["']([0-9a-f-]{36})["']/i.exec(out)?.[1];
    if (!id) throw new Error(`Couldn't read the new database id from wrangler output:\n${out}`);
  }
  saveConfigValue("cloudflare.d1_database_id", id);
  cfg = loadConfig();
  console.log(`D1 database id ${id} (saved to ${CONFIG_PATH})`);
}

// 3. Generated config
step("Writing generated config");
console.log(writeWranglerLocal(cfg));
console.log(writeXcconfig(cfg));

// 4. Migrate + deploy
step("Applying migrations");
wrangler(["d1", "migrations", "apply", "DB", "--remote", "-c", LOCAL]);
step("Deploying");
wrangler(["deploy", "-c", LOCAL]);

// 5. Secrets
step("Secrets");
let existing = new Set();
try {
  const raw = JSON.parse(wrangler(["secret", "list", "--format", "json", "-c", LOCAL], { capture: true }));
  existing = new Set(raw.map((s) => s.name));
} catch {
  /* first deploy or older wrangler: treat as none set */
}
const put = (name, value) => {
  wrangler(["secret", "put", name, "-c", LOCAL], { input: value });
  console.log(`set ${name}`);
};

let newToken = null;
if (!existing.has("API_TOKEN") || args.has("--rotate-api-token")) {
  newToken = randomBytes(32).toString("hex");
  put("API_TOKEN", newToken);
}
if (!existing.has("APNS_PRIVATE_KEY") || args.has("--update-secrets")) {
  put("APNS_PRIVATE_KEY", readFileSync(resolve(ROOT, cfg.apple.apns_key_path), "utf8"));
}
if (!existing.has("APNS_KEY_ID") || args.has("--update-secrets")) put("APNS_KEY_ID", cfg.apple.apns_key_id);
if (!existing.has("APNS_TEAM_ID") || args.has("--update-secrets")) put("APNS_TEAM_ID", cfg.apple.team_id);
if (process.env.OPENPAGER_CF_API_TOKEN) put("CF_API_TOKEN", process.env.OPENPAGER_CF_API_TOKEN);

console.log("\n✅ OpenPager is deployed.");
if (newToken) {
  console.log(`\n🔑 API_TOKEN — enter this in the iOS app. It is not stored anywhere else and won't be shown again:\n\n   ${newToken}\n`);
} else {
  console.log("API_TOKEN already set (use --rotate-api-token to replace it).");
}
