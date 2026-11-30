import type { Alert, AlertEvent, Device, Env, IntegrationKey, Monitor, Settings, Silence } from "./types";
import { parseJsonColumn } from "./util";

type Row = Record<string, unknown>;

export function rowToAlert(r: Row): Alert {
  return {
    id: r.id as string,
    dedup_key: r.dedup_key as string,
    status: r.status as Alert["status"],
    severity: r.severity as Alert["severity"],
    title: r.title as string,
    body: (r.body as string) ?? "",
    source: r.source as string,
    service: (r.service as string | null) ?? null,
    links: parseJsonColumn(r.links, []),
    details: parseJsonColumn(r.details, {}),
    monitor_id: (r.monitor_id as string | null) ?? null,
    occurrences: Number(r.occurrences),
    notify_count: Number(r.notify_count),
    silenced: Boolean(r.silenced),
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
    last_occurred_at: Number(r.last_occurred_at),
    last_notified_at: (r.last_notified_at as number | null) ?? null,
    acknowledged_at: (r.acknowledged_at as number | null) ?? null,
    resolved_at: (r.resolved_at as number | null) ?? null,
    snoozed_until: (r.snoozed_until as number | null) ?? null,
  };
}

export function rowToEvent(r: Row): AlertEvent {
  return {
    id: Number(r.id),
    alert_id: r.alert_id as string,
    created_at: Number(r.created_at),
    type: r.type as string,
    message: (r.message as string) ?? "",
    actor: (r.actor as string) ?? "system",
  };
}

export function rowToDevice(r: Row): Device {
  return {
    id: r.id as string,
    token: r.token as string,
    name: r.name as string,
    environment: r.environment as Device["environment"],
    enabled: Boolean(r.enabled),
    created_at: Number(r.created_at),
    last_seen_at: Number(r.last_seen_at),
    last_error: (r.last_error as string | null) ?? null,
    push_key: (r.push_key as string | null) ?? null,
  };
}

export function rowToMonitor(r: Row): Monitor {
  return {
    id: r.id as string,
    name: r.name as string,
    type: r.type as Monitor["type"],
    config: parseJsonColumn(r.config, {}),
    enabled: Boolean(r.enabled),
    interval_seconds: Number(r.interval_seconds),
    failure_threshold: Number(r.failure_threshold),
    recovery_threshold: Number(r.recovery_threshold),
    severity: r.severity as Monitor["severity"],
    service: (r.service as string | null) ?? null,
    auto_resolve: Boolean(r.auto_resolve),
    state: r.state as Monitor["state"],
    consecutive_failures: Number(r.consecutive_failures),
    consecutive_successes: Number(r.consecutive_successes),
    last_checked_at: (r.last_checked_at as number | null) ?? null,
    next_check_at: Number(r.next_check_at),
    last_value: (r.last_value as number | null) ?? null,
    last_message: (r.last_message as string | null) ?? null,
    heartbeat_token: (r.heartbeat_token as string | null) ?? null,
    last_heartbeat_at: (r.last_heartbeat_at as number | null) ?? null,
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  };
}

export function rowToSilence(r: Row): Silence {
  return {
    id: r.id as string,
    comment: (r.comment as string) ?? "",
    matcher: parseJsonColumn(r.matcher, {}),
    starts_at: Number(r.starts_at),
    ends_at: Number(r.ends_at),
    created_at: Number(r.created_at),
  };
}

export function rowToIntegrationKey(r: Row): IntegrationKey {
  return {
    id: r.id as string,
    name: r.name as string,
    key_prefix: r.key_prefix as string,
    default_severity: r.default_severity as IntegrationKey["default_severity"],
    default_service: (r.default_service as string | null) ?? null,
    created_at: Number(r.created_at),
    last_used_at: (r.last_used_at as number | null) ?? null,
  };
}

export const DEFAULT_SETTINGS: Settings = {
  escalation: {
    enabled: true,
    repeat_interval_minutes: 5,
    max_repeats: 12,
    severities: ["critical", "high"],
  },
  quiet_hours: {
    enabled: false,
    start: "22:00",
    end: "07:00",
    timezone: "UTC",
    min_severity: "high",
  },
  routing: {
    critical: "critical",
    high: "time-sensitive",
    warning: "active",
    info: "passive",
  },
  critical_alerts_enabled: false,
  critical_volume: 1.0,
  sound: "pager.wav",
  notify_on_resolve: true,
  max_pushes_per_minute: 30,
};

function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    if (!(k in out)) continue; // ignore unknown keys
    const cur = out[k];
    if (cur && typeof cur === "object" && !Array.isArray(cur) && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = deepMerge(cur, v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out as T;
}

export async function getSettings(env: Env): Promise<Settings> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'settings'").first<{ value: string }>();
  return deepMerge(DEFAULT_SETTINGS, parseJsonColumn(row?.value, {}));
}

export function mergeSettings(current: Settings, patch: unknown): Settings {
  return deepMerge(current, patch);
}

export async function saveSettings(env: Env, settings: Settings): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
    .bind(JSON.stringify(settings))
    .run();
}

export async function addEvent(
  env: Env,
  alertId: string,
  type: string,
  message: string,
  actor = "system",
  at = Date.now(),
): Promise<void> {
  await env.DB.prepare("INSERT INTO alert_events (alert_id, created_at, type, message, actor) VALUES (?, ?, ?, ?, ?)")
    .bind(alertId, at, type, message, actor)
    .run();
}

export async function getAlert(env: Env, id: string): Promise<Alert | null> {
  const r = await env.DB.prepare("SELECT * FROM alerts WHERE id = ?").bind(id).first();
  return r ? rowToAlert(r) : null;
}

export async function getOpenAlertByDedup(env: Env, dedupKey: string): Promise<Alert | null> {
  const r = await env.DB.prepare("SELECT * FROM alerts WHERE dedup_key = ? AND status != 'resolved'")
    .bind(dedupKey)
    .first();
  return r ? rowToAlert(r) : null;
}

export async function countTriggered(env: Env): Promise<number> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM alerts WHERE status = 'triggered'").first<{ n: number }>();
  return Number(r?.n ?? 0);
}
