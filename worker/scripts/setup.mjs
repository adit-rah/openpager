#!/usr/bin/env node
// Interactive first-time deploy: creates the D1 database, writes wrangler.local.jsonc (gitignored),
// applies migrations, deploys, and sets secrets. Safe to re-run.
//
//   cd worker && npm install && npm run setup

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

const LOCAL = "wrangler.local.jsonc";
const rl = createInterface({ input: stdin, output: stdout });
const ask = async (q, def = "") => (await rl.question(def ? `${q} [${def}]: ` : `${q}: `)).trim() || def;
const yes = async (q, def = true) => /^y/i.test(await ask(`${q} (y/n)`, def ? "y" : "n"));

function wrangler(args, { input, capture = false } = {}) {
  const r = spawnSync("npx", ["wrangler", ...args], {
    input,
    stdio: capture || input !== undefined ? ["pipe", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (r.status !== 0) {
    if (capture && r.stdout) process.stdout.write(r.stdout);
    throw new Error(`wrangler ${args.join(" ")} failed`);
  }
  return r.stdout ?? "";
}

function setJsonc(text, key, value) {
  const re = new RegExp(`("${key}"\\s*:\\s*)"[^"]*"`);
  if (!re.test(text)) throw new Error(`Couldn't find "${key}" in ${LOCAL}`);
  return text.replace(re, `$1${JSON.stringify(value)}`);
}

console.log("\n🔔 OpenPager setup\n");
wrangler(["whoami"]);

let config = existsSync(LOCAL) ? readFileSync(LOCAL, "utf8") : readFileSync("wrangler.jsonc", "utf8");

// 1. Worker name
const currentName = /"name"\s*:\s*"([^"]+)"/.exec(config)?.[1] ?? "openpager";
const name = await ask("Worker name", currentName);
config = setJsonc(config, "name", name);

// 2. D1 database
const currentDb = /"database_id"\s*:\s*"([^"]+)"/.exec(config)?.[1];
if (!currentDb || /^0{8}-/.test(currentDb)) {
  const dbName = await ask("D1 database name", "openpager");
  config = setJsonc(config, "database_name", dbName);
  let out;
  try {
    out = wrangler(["d1", "create", dbName], { capture: true });
  } catch {
    console.log(`\nIf the database already exists, find its id with: npx wrangler d1 list`);
    out = "";
  }
  let id = /database_id["']?\s*[:=]\s*["']([0-9a-f-]{36})["']/i.exec(out)?.[1];
  if (!id) id = await ask("Paste the D1 database_id");
  config = setJsonc(config, "database_id", id);
} else {
  console.log(`Using existing D1 database ${currentDb}`);
}

// 3. Bundle id + Cloudflare account
const currentBundle = /"APNS_BUNDLE_ID"\s*:\s*"([^"]*)"/.exec(config)?.[1];
const bundle = await ask("iOS bundle identifier (must match ios/Config/Local.xcconfig)", currentBundle !== "com.example.openpager" ? currentBundle : "");
config = setJsonc(config, "APNS_BUNDLE_ID", bundle);
const currentAccount = /"CF_ACCOUNT_ID"\s*:\s*"([^"]*)"/.exec(config)?.[1] ?? "";
const account = await ask("Cloudflare account ID for metric monitors (optional, Enter to skip)", currentAccount);
config = setJsonc(config, "CF_ACCOUNT_ID", account);

writeFileSync(LOCAL, config);
console.log(`\n✅ Wrote ${LOCAL} (gitignored)\n`);

// 4. Migrate + deploy
wrangler(["d1", "migrations", "apply", "DB", "--remote", "-c", LOCAL]);
wrangler(["deploy", "-c", LOCAL]);

// 5. Secrets
const secret = (key, value) => wrangler(["secret", "put", key, "-c", LOCAL], { input: value });

if (await yes("Generate and set a new API_TOKEN?", true)) {
  const token = randomBytes(32).toString("hex");
  secret("API_TOKEN", token);
  console.log(`\n🔑 API_TOKEN (enter this in the iOS app — it won't be shown again):\n\n   ${token}\n`);
}

if (await yes("Set APNs credentials now?", true)) {
  console.log("Create a key at developer.apple.com → Certificates, IDs & Profiles → Keys → + → Apple Push Notifications service (APNs).");
  const keyPath = await ask("Path to AuthKey_XXXXXXXXXX.p8");
  const pem = readFileSync(keyPath.replace(/^~/, process.env.HOME ?? "~"), "utf8");
  const keyId = await ask("Key ID", /AuthKey_([A-Z0-9]{10})\.p8$/.exec(keyPath)?.[1] ?? "");
  const teamId = await ask("Team ID");
  secret("APNS_PRIVATE_KEY", pem);
  secret("APNS_KEY_ID", keyId);
  secret("APNS_TEAM_ID", teamId);
}

if (await yes("Set a Cloudflare API token for metric monitors (Account Analytics: Read)?", false)) {
  secret("CF_API_TOKEN", await ask("CF API token"));
}

rl.close();
console.log(`\n🎉 Done. Deploy future changes with: npm run deploy\n`);
