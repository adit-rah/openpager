import type { Device, Env } from "./types";
import { base64url } from "./util";

/**
 * Minimal APNs provider client using token-based (.p8) authentication.
 * https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
 */

const APNS_PRODUCTION = "https://api.push.apple.com";
const APNS_SANDBOX = "https://api.sandbox.push.apple.com";

// Apple rejects tokens older than 1h and throttles if refreshed more often than every 20 min.
const TOKEN_TTL_MS = 45 * 60 * 1000;
let cachedJwt: { jwt: string; createdAt: number; keyId: string } | null = null;

export function apnsConfigured(env: Env): boolean {
  return Boolean(env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_PRIVATE_KEY && env.APNS_BUNDLE_ID);
}

function pemToPkcs8(pem: string): ArrayBuffer {
  const b64 = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

export async function createApnsJwt(keyId: string, teamId: string, privateKeyPem: string, iat: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8(privateKeyPem),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const header = base64url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const claims = base64url(JSON.stringify({ iss: teamId, iat }));
  const signingInput = `${header}.${claims}`;
  // WebCrypto returns the raw r||s (IEEE P1363) signature, which is exactly what JWS ES256 expects.
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64url(sig)}`;
}

async function getJwt(env: Env): Promise<string> {
  const t = Date.now();
  if (cachedJwt && cachedJwt.keyId === env.APNS_KEY_ID && t - cachedJwt.createdAt < TOKEN_TTL_MS) {
    return cachedJwt.jwt;
  }
  const jwt = await createApnsJwt(env.APNS_KEY_ID!, env.APNS_TEAM_ID!, env.APNS_PRIVATE_KEY!, Math.floor(t / 1000));
  cachedJwt = { jwt, createdAt: t, keyId: env.APNS_KEY_ID! };
  return jwt;
}

export interface ApnsMessage {
  payload: Record<string, unknown>;
  pushType: "alert" | "background";
  priority: 10 | 5;
  collapseId?: string;
  /** Seconds since epoch after which APNs stops trying to deliver. */
  expiration?: number;
}

export interface ApnsResult {
  deviceId: string;
  ok: boolean;
  status: number;
  reason?: string;
  /** Token is permanently invalid; the device should be disabled. */
  invalidToken: boolean;
}

export async function sendApns(env: Env, device: Device, msg: ApnsMessage): Promise<ApnsResult> {
  if (!apnsConfigured(env)) {
    return { deviceId: device.id, ok: false, status: 0, reason: "APNs not configured", invalidToken: false };
  }
  const origin =
    env.APNS_ORIGIN_OVERRIDE || (device.environment === "sandbox" ? APNS_SANDBOX : APNS_PRODUCTION);
  const headers: Record<string, string> = {
    authorization: `bearer ${await getJwt(env)}`,
    "apns-topic": env.APNS_BUNDLE_ID!,
    "apns-push-type": msg.pushType,
    "apns-priority": String(msg.priority),
    "content-type": "application/json",
  };
  if (msg.collapseId) headers["apns-collapse-id"] = msg.collapseId.slice(0, 64);
  if (msg.expiration !== undefined) headers["apns-expiration"] = String(msg.expiration);

  try {
    const res = await fetch(`${origin}/3/device/${device.token}`, {
      method: "POST",
      headers,
      body: JSON.stringify(msg.payload),
    });
    if (res.ok) return { deviceId: device.id, ok: true, status: res.status, invalidToken: false };
    let reason = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { reason?: string };
      if (body.reason) reason = body.reason;
    } catch {
      /* ignore */
    }
    const invalidToken =
      res.status === 410 || reason === "BadDeviceToken" || reason === "Unregistered" || reason === "DeviceTokenNotForTopic";
    if (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken") cachedJwt = null;
    return { deviceId: device.id, ok: false, status: res.status, reason, invalidToken };
  } catch (err) {
    return { deviceId: device.id, ok: false, status: 0, reason: String(err), invalidToken: false };
  }
}
