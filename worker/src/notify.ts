import { seal } from "../../shared/crypto";
import { deliver, type DeliveryResult } from "./push";
import { addEvent, countTriggered, getSettings, rowToDevice } from "./db";
import type { Alert, Env, InterruptionLevel, Settings } from "./types";
import { inDailyWindow, severityRank } from "./util";

export type NotifyKind = "trigger" | "repeat" | "resolve" | "unsnooze" | "test";

export const ALERT_CATEGORY = "OPENPAGER_ALERT";
export const RESOLVED_CATEGORY = "OPENPAGER_RESOLVED";

const SEVERITY_LABEL: Record<Alert["severity"], string> = {
  critical: "CRITICAL",
  high: "HIGH",
  warning: "WARNING",
  info: "INFO",
};

const SEVERITY_ICON: Record<Alert["severity"], string> = {
  critical: "🔴",
  high: "🟠",
  warning: "🟡",
  info: "🔵",
};

export interface Delivery {
  level: InterruptionLevel;
  quiet: boolean;
}

export function isQuietHours(settings: Settings, t: number): boolean {
  const q = settings.quiet_hours;
  return q.enabled && inDailyWindow(t, q.start, q.end, q.timezone);
}

/** Decide how loudly to deliver an alert right now. */
export function deliveryFor(alert: Pick<Alert, "severity">, settings: Settings, t: number): Delivery {
  let level: InterruptionLevel = settings.routing[alert.severity] ?? "active";
  if (level === "critical" && !settings.critical_alerts_enabled) level = "time-sensitive";
  const quiet = isQuietHours(settings, t) && severityRank(alert.severity) < severityRank(settings.quiet_hours.min_severity);
  if (quiet) level = "passive";
  return { level, quiet };
}

export function buildPayload(
  alert: Alert,
  kind: NotifyKind,
  delivery: Delivery,
  settings: Settings,
  badge: number,
): Record<string, unknown> {
  const resolved = kind === "resolve";
  const subtitleParts = [`${SEVERITY_ICON[alert.severity]} ${SEVERITY_LABEL[alert.severity]}`];
  if (alert.service) subtitleParts.push(alert.service);
  let title = alert.title;
  if (resolved) title = `✅ Resolved: ${alert.title}`;
  else if (kind === "repeat") title = `🔁 ${alert.title}`;
  else if (kind === "unsnooze") title = `⏰ ${alert.title}`;
  else if (kind === "test") title = `🧪 ${alert.title}`;

  let body = alert.body || alert.source;
  if (kind === "repeat") body = `Still unacknowledged (page #${alert.notify_count + 1}). ${body}`;
  if (kind === "unsnooze") body = `Snooze ended. ${body}`;

  const aps: Record<string, unknown> = {
    alert: { title: title.slice(0, 200), subtitle: subtitleParts.join(" · "), body: body.slice(0, 1500) },
    "interruption-level": resolved ? "passive" : delivery.level,
    "relevance-score": resolved ? 0.1 : { critical: 1, high: 0.8, warning: 0.5, info: 0.2 }[alert.severity],
    category: resolved ? RESOLVED_CATEGORY : ALERT_CATEGORY,
    "thread-id": alert.service || alert.source,
    badge,
  };
  if (!resolved && delivery.level !== "passive") {
    aps.sound =
      delivery.level === "critical"
        ? { critical: 1, name: settings.sound, volume: Math.min(1, Math.max(0, settings.critical_volume)) }
        : settings.sound;
  }
  return {
    aps,
    alert_id: alert.id,
    severity: alert.severity,
    status: alert.status,
    kind,
  };
}

/**
 * Push an alert to every enabled device. Updates notify bookkeeping and the alert timeline.
 * Returns the per-device results.
 */
export async function notifyAlert(env: Env, alert: Alert, kind: NotifyKind, settings?: Settings): Promise<DeliveryResult[]> {
  const s = settings ?? (await getSettings(env));
  const t = Date.now();

  if (alert.silenced && kind !== "test") {
    return [];
  }
  if (kind === "resolve" && !s.notify_on_resolve) return [];

  // Storm protection – count pushes in the last minute.
  if (kind !== "resolve" && kind !== "test" && s.max_pushes_per_minute > 0) {
    const recent = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM alert_events WHERE type IN ('notified', 'repeated') AND created_at > ?",
    )
      .bind(t - 60_000)
      .first<{ n: number }>();
    if (Number(recent?.n ?? 0) >= s.max_pushes_per_minute) {
      await addEvent(env, alert.id, "throttled", "Push skipped: storm protection limit reached; will retry.");
      return [];
    }
  }

  const { results: rows } = await env.DB.prepare("SELECT * FROM devices WHERE enabled = 1").all();
  const devices = rows.map(rowToDevice);
  const badge = await countTriggered(env);
  const delivery = deliveryFor(alert, s, t);
  const payload = buildPayload(alert, kind, delivery, s, badge);

  const results = await Promise.all(
    devices.map(async (d) =>
      deliver(env, d, {
        payload: d.push_key ? await sealPayload(payload, d.push_key, alert, kind) : payload,
        pushType: "alert",
        priority: delivery.level === "passive" || kind === "resolve" ? 5 : 10,
        collapseId: alert.id,
        // Pages are only useful for a while; resolves can expire quickly.
        expiration: Math.floor(t / 1000) + (kind === "resolve" ? 3600 : 6 * 3600),
      }),
    ),
  );

  const stmts: D1PreparedStatement[] = [];
  for (const r of results) {
    if (r.ok) {
      stmts.push(env.DB.prepare("UPDATE devices SET last_error = NULL WHERE id = ?").bind(r.deviceId));
    } else {
      stmts.push(
        env.DB.prepare("UPDATE devices SET last_error = ?, enabled = CASE WHEN ? THEN 0 ELSE enabled END WHERE id = ?").bind(
          r.reason ?? `HTTP ${r.status}`,
          r.invalidToken ? 1 : 0,
          r.deviceId,
        ),
      );
    }
  }

  const delivered = results.filter((r) => r.ok).length;
  const failures = results.filter((r) => !r.ok).map((r) => r.reason ?? `HTTP ${r.status}`);
  if (kind !== "resolve") {
    stmts.push(
      env.DB.prepare("UPDATE alerts SET last_notified_at = ?, notify_count = notify_count + 1 WHERE id = ?").bind(
        t,
        alert.id,
      ),
    );
  }
  let message: string;
  if (devices.length === 0) message = "No devices registered — open the iOS app to register.";
  else {
    message = `Delivered to ${delivered}/${devices.length} device(s) as ${kind === "resolve" ? "passive" : delivery.level}`;
    if (delivery.quiet) message += " (quiet hours)";
    if (failures.length) message += `. Errors: ${[...new Set(failures)].join(", ")}`;
  }
  const eventType = kind === "resolve" ? "resolve_notified" : kind === "repeat" ? "repeated" : "notified";
  stmts.push(
    env.DB.prepare("INSERT INTO alert_events (alert_id, created_at, type, message, actor) VALUES (?, ?, ?, ?, 'system')").bind(
      alert.id,
      t,
      eventType,
      message,
    ),
  );
  await env.DB.batch(stmts);
  return results;
}

const GENERIC_BODY: Record<NotifyKind, (a: Alert) => string> = {
  trigger: (a) => `New ${a.severity} alert`,
  repeat: () => "Alert still unacknowledged",
  unsnooze: () => "Snoozed alert is back",
  resolve: () => "Alert resolved",
  test: () => "Test page",
};

/**
 * End-to-end encrypt the human-readable parts of a payload for one device.
 * Only generic text, loudness (interruption level, sound) and the opaque alert id stay in the clear;
 * the app's Notification Service Extension decrypts `e` and restores title/subtitle/body/thread.
 */
export async function sealPayload(
  payload: Record<string, unknown>,
  pushKey: string,
  alert: Alert,
  kind: NotifyKind,
): Promise<Record<string, unknown>> {
  const aps = { ...(payload.aps as Record<string, unknown>) };
  const visible = aps.alert as { title: string; subtitle?: string; body: string };
  const secret = { title: visible.title, subtitle: visible.subtitle, body: visible.body, thread_id: aps["thread-id"] };
  aps.alert = { title: "OpenPager", body: GENERIC_BODY[kind](alert) };
  aps["mutable-content"] = 1;
  delete aps["thread-id"];
  return { aps, e: await seal(pushKey, JSON.stringify(secret)), alert_id: alert.id, kind };
}
