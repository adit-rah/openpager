import { sendApns, type ApnsMessage, type ApnsResult } from "../../shared/apns";
import type { Device, Env } from "./types";

/**
 * How pushes leave this server:
 *
 *  - "direct": we hold an APNs key for the app's bundle id (you built the app yourself).
 *  - "relay":  we forward to an OpenPager Relay run by whoever publishes the app you installed
 *              (e.g. the App Store build). Content is end-to-end encrypted per device.
 *  - "none":   nothing configured; pushes are recorded as failed on the alert timeline.
 */
export type PushMode = "direct" | "relay" | "none";

export function directConfigured(env: Env): boolean {
  return Boolean(env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_PRIVATE_KEY && env.APNS_BUNDLE_ID);
}

export function pushMode(env: Env): PushMode {
  const explicit = env.PUSH_MODE?.trim().toLowerCase();
  if (explicit === "direct") return directConfigured(env) ? "direct" : "none";
  if (explicit === "relay") return env.RELAY_URL ? "relay" : "none";
  if (directConfigured(env)) return "direct";
  if (env.RELAY_URL) return "relay";
  return "none";
}

export interface DeliveryResult extends ApnsResult {
  deviceId: string;
}

export async function deliver(env: Env, device: Device, msg: ApnsMessage): Promise<DeliveryResult> {
  const mode = pushMode(env);
  const target = { token: device.token, environment: device.environment };
  let r: ApnsResult;
  if (mode === "direct") {
    r = await sendApns(
      {
        keyId: env.APNS_KEY_ID!,
        teamId: env.APNS_TEAM_ID!,
        privateKey: env.APNS_PRIVATE_KEY!,
        bundleId: env.APNS_BUNDLE_ID!,
        originOverride: env.APNS_ORIGIN_OVERRIDE,
      },
      target,
      msg,
    );
  } else if (mode === "relay") {
    r = await sendViaRelay(env, target, msg);
  } else {
    r = { ok: false, status: 0, reason: "Push not configured (set APNs credentials or RELAY_URL)", invalidToken: false };
  }
  return { ...r, deviceId: device.id };
}

// ---------------------------------------------------------------------------
// Relay client
// ---------------------------------------------------------------------------

interface RelayCredentials {
  id: string;
  secret: string;
  relay: string;
}

function relayBase(env: Env): string {
  return env.RELAY_URL!.replace(/\/+$/, "");
}

async function loadRelayCredentials(env: Env): Promise<RelayCredentials | null> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'relay_installation'").first<{ value: string }>();
  if (!row) return null;
  try {
    const c = JSON.parse(row.value) as RelayCredentials;
    // Credentials belong to one relay; switching RELAY_URL re-registers.
    return c.relay === relayBase(env) ? c : null;
  } catch {
    return null;
  }
}

// One registration at a time per isolate, so parallel pushes to several devices share it.
let inflightRegistration: Promise<RelayCredentials> | null = null;

async function relayCredentials(env: Env): Promise<RelayCredentials> {
  const stored = await loadRelayCredentials(env);
  if (stored) return stored;
  inflightRegistration ??= registerWithRelay(env).finally(() => (inflightRegistration = null));
  return inflightRegistration;
}

/** Forget credentials the relay rejected – unless another request already replaced them. */
async function forgetRelayCredentials(env: Env, rejected: RelayCredentials): Promise<void> {
  const current = await loadRelayCredentials(env);
  if (current?.id === rejected.id) await env.DB.prepare("DELETE FROM settings WHERE key = 'relay_installation'").run();
}

/** Register this server with the relay and remember the installation credentials. */
async function registerWithRelay(env: Env): Promise<RelayCredentials> {
  const res = await fetch(`${relayBase(env)}/v1/installations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client: "openpager-worker" }),
  });
  const body = (await res.json().catch(() => ({}))) as { id?: string; secret?: string; error?: string };
  if (!res.ok || !body.id || !body.secret) {
    throw new Error(`Relay registration failed: ${body.error ?? `HTTP ${res.status}`}`);
  }
  const creds = { id: body.id, secret: body.secret, relay: relayBase(env) };
  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES ('relay_installation', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
    .bind(JSON.stringify(creds))
    .run();
  return creds;
}

async function sendViaRelay(
  env: Env,
  target: { token: string; environment: "production" | "sandbox" },
  msg: ApnsMessage,
  retried = false,
): Promise<ApnsResult> {
  try {
    const creds = await relayCredentials(env);
    const res = await fetch(`${relayBase(env)}/v1/push`, {
      method: "POST",
      headers: { authorization: `Bearer ${creds.id}.${creds.secret}`, "content-type": "application/json" },
      body: JSON.stringify({
        token: target.token,
        environment: target.environment,
        payload: msg.payload,
        priority: msg.priority,
        collapse_id: msg.collapseId,
        expiration: msg.expiration,
      }),
    });
    if (res.status === 401 && !retried) {
      // Installation was revoked or the relay's database was reset – register again once.
      await forgetRelayCredentials(env, creds);
      return sendViaRelay(env, target, msg, true);
    }
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; status?: number; reason?: string; invalid_token?: boolean; error?: string };
    if (!res.ok) {
      return { ok: false, status: res.status, reason: `Relay: ${body.error ?? `HTTP ${res.status}`}`, invalidToken: false };
    }
    return {
      ok: Boolean(body.ok),
      status: Number(body.status ?? res.status),
      reason: body.reason,
      invalidToken: Boolean(body.invalid_token),
    };
  } catch (err) {
    return { ok: false, status: 0, reason: `Relay unreachable: ${err instanceof Error ? err.message : String(err)}`, invalidToken: false };
  }
}
