import type { Env, IntegrationKey } from "./types";
import { HttpError, safeEqual, sha256Hex } from "./util";
import { rowToIntegrationKey } from "./db";

function bearer(req: Request): string | null {
  const h = req.headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : null;
}

/** Admin auth: the iOS app and anything managing the pager. */
export function requireAdmin(req: Request, env: Env): void {
  if (!env.API_TOKEN || env.API_TOKEN.length < 16) {
    throw new HttpError(500, "Server misconfigured: set the API_TOKEN secret (at least 16 characters)");
  }
  const token = bearer(req);
  if (!token || !safeEqual(token, env.API_TOKEN)) throw new HttpError(401, "Unauthorized");
}

export interface IngestAuth {
  kind: "admin" | "integration";
  key: IntegrationKey | null;
  name: string;
}

/**
 * Ingest auth. Accepts the admin token or an integration key, supplied as any of:
 *   Authorization: Bearer <key> | cf-webhook-auth: <key> (Cloudflare) | X-OpenPager-Key: <key> |
 *   ?key=<key> | "routing_key" in a PagerDuty-style body.
 */
export async function requireIngest(req: Request, env: Env, bodyKey?: string | null): Promise<IngestAuth> {
  const url = new URL(req.url);
  const candidates = [
    bearer(req),
    req.headers.get("cf-webhook-auth"),
    req.headers.get("x-openpager-key"),
    url.searchParams.get("key"),
    bodyKey ?? null,
  ].filter((c): c is string => Boolean(c && c.trim()));

  for (const c of candidates) {
    if (env.API_TOKEN && env.API_TOKEN.length >= 16 && safeEqual(c, env.API_TOKEN)) {
      return { kind: "admin", key: null, name: "admin" };
    }
  }
  for (const c of candidates) {
    const hash = await sha256Hex(c.trim());
    const row = await env.DB.prepare("SELECT * FROM integration_keys WHERE key_hash = ?").bind(hash).first();
    if (row) {
      const key = rowToIntegrationKey(row);
      await env.DB.prepare("UPDATE integration_keys SET last_used_at = ? WHERE id = ?").bind(Date.now(), key.id).run();
      return { kind: "integration", key, name: `integration:${key.name}` };
    }
  }
  throw new HttpError(401, "Unauthorized: missing or invalid integration key");
}
