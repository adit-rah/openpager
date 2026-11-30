// Shared helpers for worker/scripts/setup.mjs and relay/scripts/setup.mjs.
import { spawnSync } from "node:child_process";
import { loadConfig, saveConfigValue } from "../configure.mjs";

export const LOCAL = "wrangler.local.jsonc";

export function step(msg) {
  console.log(`\n▶ ${msg}`);
}

/** Run wrangler in the current directory. `input` is piped to stdin; `capture` returns stdout. */
export function wrangler(argv, { input, capture = false } = {}) {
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

/** Find a D1 database by name or create it; saves the id at `idPath` in the config. Returns fresh config. */
export function ensureD1(name, idPath) {
  step(`Finding or creating D1 database "${name}"`);
  const list = JSON.parse(wrangler(["d1", "list", "--json"], { capture: true }) || "[]");
  let id = list.find((d) => d.name === name)?.uuid;
  if (!id) {
    const out = wrangler(["d1", "create", name], { capture: true });
    id = /database_id["']?\s*[:=]\s*["']([0-9a-f-]{36})["']/i.exec(out)?.[1];
    if (!id) throw new Error(`Couldn't read the new database id from wrangler output:\n${out}`);
  }
  saveConfigValue(idPath, id);
  console.log(`D1 "${name}" = ${id}`);
  return loadConfig();
}

export function existingSecrets() {
  try {
    return new Set(JSON.parse(wrangler(["secret", "list", "--format", "json", "-c", LOCAL], { capture: true })).map((s) => s.name));
  } catch {
    return new Set();
  }
}

export function putSecret(name, value) {
  wrangler(["secret", "put", name, "-c", LOCAL], { input: value });
  console.log(`set ${name}`);
}
