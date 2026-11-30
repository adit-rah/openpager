#!/usr/bin/env node
// Generates the gitignored, deployment-specific files from one config:
//
//   openpager.config.json  ──▶  worker/wrangler.local.jsonc   (your OpenPager server)
//                          ├─▶  relay/wrangler.local.jsonc    (only if you publish an app build)
//                          └─▶  ios/Config/Local.xcconfig     (only if you build the app)
//
// Nothing personal is ever written to tracked files. Every value can also come from an
// environment variable (handy for CI and agents); env wins over the file.
//
//   node scripts/configure.mjs [--only=worker|relay|ios] [--check]
//
// No dependencies – plain Node 20+.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_PATH = process.env.OPENPAGER_CONFIG
  ? resolve(process.env.OPENPAGER_CONFIG)
  : join(ROOT, "openpager.config.json");

/** Relay for the official OpenPager iOS app. Forks that publish their own build run their own relay. */
export const OFFICIAL_RELAY_URL = "https://openpager-relay.alders.dev";

/** [config path, env var, default, description] */
export const FIELDS = [
  ["server.push_mode", "OPENPAGER_PUSH_MODE", "relay", '"relay" (use a published app via its relay) or "direct" (your own APNs key)'],
  ["server.relay_url", "OPENPAGER_RELAY_URL", OFFICIAL_RELAY_URL, "Relay of the app build you installed (defaults to the official app's)"],
  ["server.custom_domain", "OPENPAGER_DOMAIN", "", "Custom domain for the server, e.g. pager.example.com (optional)"],
  ["server.worker_name", "OPENPAGER_WORKER_NAME", "openpager", "Worker name"],
  ["server.d1_database_name", "OPENPAGER_D1_NAME", "openpager", "D1 database name"],
  ["server.d1_database_id", "OPENPAGER_D1_ID", "", "D1 database id (setup fills this in)"],
  ["server.cloudflare_account_id", "OPENPAGER_CF_ACCOUNT_ID", "", "Account id for Cloudflare metric monitors (optional)"],
  ["apple.team_id", "OPENPAGER_TEAM_ID", "", "10-character Apple Developer Team ID"],
  ["apple.bundle_id", "OPENPAGER_BUNDLE_ID", "", "Bundle id of your app build, e.g. com.yourname.openpager"],
  ["apple.apns_key_id", "OPENPAGER_APNS_KEY_ID", "", "Key ID of the APNs auth key (.p8)"],
  ["apple.apns_key_path", "OPENPAGER_APNS_KEY_PATH", "", "Path to AuthKey_XXXXXXXXXX.p8 (relative to repo root)"],
  ["relay.worker_name", "OPENPAGER_RELAY_WORKER_NAME", "openpager-relay", "Relay Worker name"],
  ["relay.d1_database_name", "OPENPAGER_RELAY_D1_NAME", "openpager-relay", "Relay D1 database name"],
  ["relay.d1_database_id", "OPENPAGER_RELAY_D1_ID", "", "Relay D1 database id (setup fills this in)"],
  ["relay.custom_domain", "OPENPAGER_RELAY_DOMAIN", "", "Custom domain for the relay (optional)"],
];

const APNS_FIELDS = ["apple.team_id", "apple.bundle_id", "apple.apns_key_id", "apple.apns_key_path"];

/** Which fields each target needs, given the rest of the config. */
function requiredFields(cfg, target) {
  switch (target) {
    case "worker":
      return ["server.push_mode", ...(cfg.server.push_mode === "direct" ? APNS_FIELDS : ["server.relay_url"])];
    case "relay":
      return APNS_FIELDS;
    case "ios":
      return ["apple.team_id", "apple.bundle_id"];
    default:
      throw new Error(`Unknown target ${target}`);
  }
}

const PLACEHOLDERS = {
  "apple.team_id": ["ABCDE12345"],
  "apple.bundle_id": ["com.example.openpager", "com.yourname.openpager"],
  "apple.apns_key_id": ["XXXXXXXXXX"],
};

export function getPath(obj, path) {
  return path.split(".").reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), obj);
}

function setPath(obj, path, value) {
  const keys = path.split(".");
  let o = obj;
  for (const k of keys.slice(0, -1)) o = o[k] ??= {};
  o[keys.at(-1)] = value;
}

/** Merged config: defaults < file < environment. */
export function loadConfig() {
  const file = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, "utf8")) : {};
  const cfg = {};
  for (const [path, env, def] of FIELDS) {
    setPath(cfg, path, String(process.env[env] ?? getPath(file, path) ?? def).trim());
  }
  return cfg;
}

/** Persist a value back into openpager.config.json (e.g. a D1 id once created). */
export function saveConfigValue(path, value) {
  const file = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, "utf8")) : {};
  setPath(file, path, value);
  writeFileSync(CONFIG_PATH, JSON.stringify(file, null, 2) + "\n");
}

/** Human-readable problems for the given targets ("worker", "relay", "ios"). */
export function validate(cfg, targets) {
  const problems = [];
  const required = new Set(targets.flatMap((t) => requiredFields(cfg, t)));
  for (const [path, env, , desc] of FIELDS) {
    const v = getPath(cfg, path);
    if (!required.has(path)) continue;
    if (!v) problems.push(`${path} (or $${env}) is required: ${desc}`);
    else if (PLACEHOLDERS[path]?.includes(v)) problems.push(`${path} is still the example value — use your own`);
  }
  if (!["relay", "direct"].includes(cfg.server.push_mode)) problems.push(`server.push_mode must be "relay" or "direct"`);
  if (required.has("server.relay_url") && cfg.server.relay_url && !/^https?:\/\/[^/]+/.test(cfg.server.relay_url)) {
    problems.push("server.relay_url must be an http(s) URL");
  }
  const team = cfg.apple.team_id;
  if (required.has("apple.team_id") && team && !/^[A-Z0-9]{10}$/.test(team)) {
    problems.push(`apple.team_id "${team}" should be 10 uppercase letters/digits`);
  }
  const bundle = cfg.apple.bundle_id;
  if (required.has("apple.bundle_id") && bundle && !/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(bundle)) {
    problems.push(`apple.bundle_id "${bundle}" is not a valid bundle identifier`);
  }
  if (required.has("apple.apns_key_path") && cfg.apple.apns_key_path && !existsSync(resolve(ROOT, cfg.apple.apns_key_path))) {
    problems.push(`apple.apns_key_path: ${cfg.apple.apns_key_path} not found`);
  }
  return problems;
}

const HEADER = "// Generated by scripts/configure.mjs from openpager.config.json — do not edit or commit.\n";

export function writeXcconfig(cfg) {
  const out = join(ROOT, "ios/Config/Local.xcconfig");
  writeFileSync(out, `${HEADER}DEVELOPMENT_TEAM = ${cfg.apple.team_id}\nOPENPAGER_BUNDLE_ID = ${cfg.apple.bundle_id}\n`);
  return out;
}

/** Serve the Worker on a custom domain (Cloudflare creates the DNS record and certificate). */
function setCustomDomain(text, domain, file) {
  if (!domain) return text;
  const host = domain.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const re = /("main"\s*:\s*"[^"]*",)/;
  if (!re.test(text)) throw new Error(`"main" not found in ${file}`);
  return text.replace(re, `$1\n  "routes": [{ "pattern": ${JSON.stringify(host)}, "custom_domain": true }],`);
}

function setJsonc(text, key, value, file) {
  const re = new RegExp(`("${key}"\\s*:\\s*)"[^"]*"`);
  if (!re.test(text)) throw new Error(`"${key}" not found in ${file}`);
  return text.replace(re, `$1${JSON.stringify(value)}`);
}

/** Writes <dir>/wrangler.local.jsonc for "worker" or "relay". */
export function writeWranglerLocal(cfg, target) {
  const dir = target === "relay" ? "relay" : "worker";
  const src = `${dir}/wrangler.jsonc`;
  let text = HEADER + readFileSync(join(ROOT, src), "utf8");
  if (target === "relay") {
    text = setJsonc(text, "name", cfg.relay.worker_name, src);
    text = setJsonc(text, "database_name", cfg.relay.d1_database_name, src);
    if (cfg.relay.d1_database_id) text = setJsonc(text, "database_id", cfg.relay.d1_database_id, src);
    text = setJsonc(text, "APNS_BUNDLE_ID", cfg.apple.bundle_id, src);
    text = setCustomDomain(text, cfg.relay.custom_domain, src);
  } else {
    text = setJsonc(text, "name", cfg.server.worker_name, src);
    text = setJsonc(text, "database_name", cfg.server.d1_database_name, src);
    if (cfg.server.d1_database_id) text = setJsonc(text, "database_id", cfg.server.d1_database_id, src);
    text = setJsonc(text, "PUSH_MODE", cfg.server.push_mode, src);
    text = setJsonc(text, "RELAY_URL", cfg.server.push_mode === "relay" ? cfg.server.relay_url : "", src);
    text = setJsonc(text, "APNS_BUNDLE_ID", cfg.server.push_mode === "direct" ? cfg.apple.bundle_id : "", src);
    text = setJsonc(text, "CF_ACCOUNT_ID", cfg.server.cloudflare_account_id, src);
    text = setCustomDomain(text, cfg.server.custom_domain, src);
  }
  const out = join(ROOT, dir, "wrangler.local.jsonc");
  writeFileSync(out, text);
  return out;
}

// ---------------------------------------------------------------------------

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const check = process.argv.includes("--check");
  const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
  if (!existsSync(CONFIG_PATH)) {
    console.error(`No config at ${CONFIG_PATH} — using environment variables only.`);
    console.error(`Tip: cp openpager.config.example.json openpager.config.json\n`);
  }
  const cfg = loadConfig();
  // By default: the server always; the app if Apple details are present; the relay only on request.
  const appleFilledIn = ["apple.team_id", "apple.bundle_id"].every((p) => getPath(cfg, p) && !PLACEHOLDERS[p].includes(getPath(cfg, p)));
  const targets = only ? [only] : ["worker", ...(appleFilledIn ? ["ios"] : [])];
  const problems = validate(cfg, targets);
  if (problems.length) {
    console.error(`Config problems (${targets.join(", ")}):\n  - ` + problems.join("\n  - "));
    process.exit(1);
  }
  if (check) {
    console.log(`Config OK for: ${targets.join(", ")}`);
    process.exit(0);
  }
  for (const t of targets) console.log(`wrote ${t === "ios" ? writeXcconfig(cfg) : writeWranglerLocal(cfg, t)}`);
}
