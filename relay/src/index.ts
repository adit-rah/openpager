/**
 * OpenPager Relay
 *
 * Run by whoever publishes an OpenPager iOS build (e.g. the App Store app). Self-hosted OpenPager
 * servers can't sign APNs requests for an app they don't own, so they forward pushes here.
 *
 * - Servers self-register (POST /v1/installations) and authenticate pushes with the returned secret.
 * - Payloads are validated against a strict shape: only notification fields OpenPager uses, small size.
 * - Content is end-to-end encrypted by the server (field `e`); the relay never sees alert text.
 * - Per-IP, per-installation and per-device-token rate limits.
 * - Nothing about pushes is stored except a per-installation counter.
 */
import { sendApns } from "../../shared/apns";

export interface Env {
  DB: D1Database;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_PRIVATE_KEY?: string;
  APNS_BUNDLE_ID?: string;
  APNS_ORIGIN_OVERRIDE?: string;
  ALLOW_REGISTRATION?: string;
  REGISTER_LIMITER?: RateLimit;
  INSTALLATION_LIMITER?: RateLimit;
  TOKEN_LIMITER?: RateLimit;
}

const MAX_PAYLOAD_BYTES = 4096;
const APS_KEYS = new Set([
  "alert",
  "sound",
  "badge",
  "interruption-level",
  "relevance-score",
  "category",
  "thread-id",
  "mutable-content",
]);
const TOP_KEYS = new Set(["aps", "e", "alert_id", "kind", "severity", "status"]);
const LEVELS = new Set(["critical", "time-sensitive", "active", "passive"]);

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });

function randomToken(bytes: number): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...buf)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function limited(limiter: RateLimit | undefined, key: string): Promise<boolean> {
  if (!limiter) return false;
  const { success } = await limiter.limit({ key });
  return !success;
}

function apnsConfigured(env: Env): boolean {
  return Boolean(env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_PRIVATE_KEY && env.APNS_BUNDLE_ID);
}

/** Reject anything that isn't a well-formed OpenPager notification. */
function validatePayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new HttpError(400, "payload must be an object");
  const p = payload as Record<string, unknown>;
  for (const k of Object.keys(p)) if (!TOP_KEYS.has(k)) throw new HttpError(400, `payload.${k} is not allowed`);
  const aps = p.aps as Record<string, unknown> | undefined;
  if (!aps || typeof aps !== "object") throw new HttpError(400, "payload.aps is required");
  for (const k of Object.keys(aps)) if (!APS_KEYS.has(k)) throw new HttpError(400, `aps.${k} is not allowed`);
  const alert = aps.alert as Record<string, unknown> | undefined;
  if (!alert || typeof alert !== "object") throw new HttpError(400, "aps.alert is required");
  for (const [k, v] of Object.entries(alert)) {
    if (!["title", "subtitle", "body"].includes(k) || typeof v !== "string") throw new HttpError(400, `aps.alert.${k} is invalid`);
  }
  if (aps.category !== undefined && !/^OPENPAGER_[A-Z_]+$/.test(String(aps.category))) throw new HttpError(400, "aps.category is invalid");
  if (aps["interruption-level"] !== undefined && !LEVELS.has(String(aps["interruption-level"]))) {
    throw new HttpError(400, "aps.interruption-level is invalid");
  }
  if (p.e !== undefined && (typeof p.e !== "string" || !/^[A-Za-z0-9+/=]+$/.test(p.e))) throw new HttpError(400, "payload.e must be base64");
  if (new TextEncoder().encode(JSON.stringify(p)).length > MAX_PAYLOAD_BYTES) throw new HttpError(413, "payload too large");
  return p;
}

async function authenticate(req: Request, env: Env): Promise<{ id: string }> {
  const m = /^Bearer\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) throw new HttpError(401, "Unauthorized");
  const row = await env.DB.prepare("SELECT id, secret_hash, disabled FROM installations WHERE id = ?")
    .bind(m[1])
    .first<{ id: string; secret_hash: string; disabled: number }>();
  if (!row || row.secret_hash !== (await sha256Hex(m[2]))) throw new HttpError(401, "Unauthorized");
  if (row.disabled) throw new HttpError(403, "This installation has been disabled by the relay operator");
  return { id: row.id };
}

async function handle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
    return json({
      name: "OpenPager Relay",
      ok: apnsConfigured(env),
      bundle_id: env.APNS_BUNDLE_ID ?? null,
      registration_open: env.ALLOW_REGISTRATION !== "false",
    });
  }

  if (req.method === "POST" && url.pathname === "/v1/installations") {
    if (env.ALLOW_REGISTRATION === "false") throw new HttpError(403, "Registration is closed on this relay");
    if (await limited(env.REGISTER_LIMITER, req.headers.get("cf-connecting-ip") ?? "unknown")) throw new HttpError(429, "Too many registrations");
    const id = randomToken(12);
    const secret = randomToken(32);
    await env.DB.prepare("INSERT INTO installations (id, secret_hash, created_at) VALUES (?, ?, ?)")
      .bind(id, await sha256Hex(secret), Date.now())
      .run();
    return json({ id, secret }, 201);
  }

  if (req.method === "POST" && url.pathname === "/v1/push") {
    const inst = await authenticate(req, env);
    if (!apnsConfigured(env)) throw new HttpError(503, "Relay is not configured with APNs credentials");
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      throw new HttpError(400, "Body must be JSON");
    }
    const token = String(body.token ?? "");
    if (!/^[0-9a-fA-F]{32,200}$/.test(token)) throw new HttpError(400, "token must be a hex APNs device token");
    const environment = body.environment === "sandbox" ? "sandbox" : "production";
    const payload = validatePayload(body.payload);
    const priority = body.priority === 5 ? 5 : 10;
    const collapseId = typeof body.collapse_id === "string" ? body.collapse_id.slice(0, 64) : undefined;
    const nowS = Math.floor(Date.now() / 1000);
    // Pages are only useful for a while: cap expiry at 24h.
    const expiration = typeof body.expiration === "number" ? Math.min(body.expiration, nowS + 86400) : nowS + 3600;

    if (await limited(env.INSTALLATION_LIMITER, inst.id)) throw new HttpError(429, "Rate limit exceeded for this installation");
    if (await limited(env.TOKEN_LIMITER, token)) throw new HttpError(429, "Rate limit exceeded for this device");

    const r = await sendApns(
      {
        keyId: env.APNS_KEY_ID!,
        teamId: env.APNS_TEAM_ID!,
        privateKey: env.APNS_PRIVATE_KEY!,
        bundleId: env.APNS_BUNDLE_ID!,
        originOverride: env.APNS_ORIGIN_OVERRIDE,
      },
      { token, environment },
      { payload, pushType: "alert", priority, collapseId, expiration },
    );
    await env.DB.prepare("UPDATE installations SET last_used_at = ?, push_count = push_count + 1 WHERE id = ?")
      .bind(Date.now(), inst.id)
      .run();
    return json({ ok: r.ok, status: r.status, reason: r.reason ?? null, invalid_token: r.invalidToken });
  }

  return json({ error: "Not found" }, 404);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await handle(req, env);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error("Unhandled error", err);
      return json({ error: "Internal error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
