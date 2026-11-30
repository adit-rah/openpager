/**
 * Minimal, dependency-free APNs provider client (token-based .p8 auth), shared by the
 * OpenPager Worker (direct mode) and the OpenPager Relay.
 * https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
 */

export interface ApnsCredentials {
  keyId: string;
  teamId: string;
  /** Contents of the .p8 file. */
  privateKey: string;
  /** apns-topic: the app's bundle identifier. */
  bundleId: string;
  /** Testing only: replaces https://api(.sandbox).push.apple.com */
  originOverride?: string;
}

export interface ApnsTarget {
  token: string;
  environment: "production" | "sandbox";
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
  ok: boolean;
  status: number;
  reason?: string;
  /** Token is permanently invalid; stop sending to it. */
  invalidToken: boolean;
}

const APNS_PRODUCTION = "https://api.push.apple.com";
const APNS_SANDBOX = "https://api.sandbox.push.apple.com";

// Apple rejects tokens older than 1h and throttles if refreshed more often than every 20 min.
const TOKEN_TTL_MS = 45 * 60 * 1000;
let cachedJwt: { jwt: string; createdAt: number; keyId: string } | null = null;

export function base64url(input: ArrayBuffer | Uint8Array | string): string {
  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : input instanceof Uint8Array ? input : new Uint8Array(input);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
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
  const key = await crypto.subtle.importKey("pkcs8", pemToPkcs8(privateKeyPem), { name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
  ]);
  const signingInput = `${base64url(JSON.stringify({ alg: "ES256", kid: keyId }))}.${base64url(JSON.stringify({ iss: teamId, iat }))}`;
  // WebCrypto returns the raw r||s (IEEE P1363) signature, which is exactly what JWS ES256 expects.
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64url(sig)}`;
}

async function getJwt(c: ApnsCredentials): Promise<string> {
  const t = Date.now();
  if (cachedJwt && cachedJwt.keyId === c.keyId && t - cachedJwt.createdAt < TOKEN_TTL_MS) return cachedJwt.jwt;
  const jwt = await createApnsJwt(c.keyId, c.teamId, c.privateKey, Math.floor(t / 1000));
  cachedJwt = { jwt, createdAt: t, keyId: c.keyId };
  return jwt;
}

export async function sendApns(c: ApnsCredentials, target: ApnsTarget, msg: ApnsMessage): Promise<ApnsResult> {
  const origin = c.originOverride || (target.environment === "sandbox" ? APNS_SANDBOX : APNS_PRODUCTION);
  const headers: Record<string, string> = {
    authorization: `bearer ${await getJwt(c)}`,
    "apns-topic": c.bundleId,
    "apns-push-type": msg.pushType,
    "apns-priority": String(msg.priority),
    "content-type": "application/json",
  };
  if (msg.collapseId) headers["apns-collapse-id"] = msg.collapseId.slice(0, 64);
  if (msg.expiration !== undefined) headers["apns-expiration"] = String(msg.expiration);

  try {
    const res = await fetch(`${origin}/3/device/${target.token}`, { method: "POST", headers, body: JSON.stringify(msg.payload) });
    if (res.ok) return { ok: true, status: res.status, invalidToken: false };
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
    return { ok: false, status: res.status, reason, invalidToken };
  } catch (err) {
    return { ok: false, status: 0, reason: String(err), invalidToken: false };
  }
}
