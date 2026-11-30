import { addEvent, getAlert, getOpenAlertByDedup, getSettings, rowToSilence } from "./db";
import { deliveryFor, notifyAlert } from "./notify";
import type { Alert, Env, Silence, SilenceMatcher, TriggerInput } from "./types";
import { HttpError, newId, sha256Hex } from "./util";

export function silenceMatches(m: SilenceMatcher, a: Pick<Alert, "service" | "source" | "severity" | "monitor_id" | "title">): boolean {
  if (m.service && m.service !== a.service) return false;
  if (m.source && m.source !== a.source) return false;
  if (m.severity && m.severity !== a.severity) return false;
  if (m.monitor_id && m.monitor_id !== a.monitor_id) return false;
  if (m.title_contains && !a.title.toLowerCase().includes(m.title_contains.toLowerCase())) return false;
  return true;
}

export async function activeSilences(env: Env, t = Date.now()): Promise<Silence[]> {
  const { results } = await env.DB.prepare("SELECT * FROM silences WHERE starts_at <= ? AND ends_at > ?").bind(t, t).all();
  return results.map(rowToSilence);
}

export interface TriggerResult {
  alert: Alert;
  created: boolean;
}

/**
 * Create a new alert, or bump the occurrence count of the matching open alert (same dedup key).
 * New, un-silenced alerts are pushed immediately.
 */
export async function triggerAlert(env: Env, input: TriggerInput, actor = "system"): Promise<TriggerResult> {
  const t = Date.now();
  const dedupKey =
    input.dedup_key?.trim() ||
    `auto:${(await sha256Hex(`${input.source}|${input.service ?? ""}|${input.title}`)).slice(0, 32)}`;

  const existing = await getOpenAlertByDedup(env, dedupKey);
  if (existing) {
    await env.DB.prepare(
      "UPDATE alerts SET occurrences = occurrences + 1, last_occurred_at = ?, updated_at = ?, body = ?, details = ? WHERE id = ?",
    )
      .bind(
        t,
        t,
        input.body ?? existing.body,
        JSON.stringify(input.details ?? existing.details),
        existing.id,
      )
      .run();
    await addEvent(env, existing.id, "deduplicated", input.body ? `Re-triggered: ${input.body}` : "Re-triggered", actor, t);
    return { alert: (await getAlert(env, existing.id))!, created: false };
  }

  const draft = {
    service: input.service ?? null,
    source: input.source,
    severity: input.severity ?? "high",
    monitor_id: input.monitor_id ?? null,
    title: input.title,
  };
  const silences = await activeSilences(env, t);
  const silence = silences.find((s) => silenceMatches(s.matcher, draft));

  const id = newId();
  try {
    await env.DB.prepare(
      `INSERT INTO alerts (id, dedup_key, status, severity, title, body, source, service, links, details, monitor_id,
         silenced, created_at, updated_at, last_occurred_at)
       VALUES (?, ?, 'triggered', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        dedupKey,
        draft.severity,
        input.title,
        input.body ?? "",
        input.source,
        draft.service,
        JSON.stringify(input.links ?? []),
        JSON.stringify(input.details ?? {}),
        draft.monitor_id,
        silence ? 1 : 0,
        t,
        t,
        t,
      )
      .run();
  } catch (err) {
    // Lost a race with a concurrent trigger for the same dedup key – treat as a duplicate.
    const raced = await getOpenAlertByDedup(env, dedupKey);
    if (raced) return triggerAlert(env, input, actor);
    throw err;
  }
  await addEvent(env, id, "triggered", `Triggered by ${actor} via ${input.source}`, actor, t);
  if (silence) {
    await addEvent(env, id, "silenced", `Silenced by maintenance window${silence.comment ? `: ${silence.comment}` : ""}`, "system", t);
  }

  const alert = (await getAlert(env, id))!;
  if (!alert.silenced) await notifyAlert(env, alert, "trigger");
  return { alert: (await getAlert(env, id))!, created: true };
}

async function requireAlert(env: Env, id: string): Promise<Alert> {
  const a = await getAlert(env, id);
  if (!a) throw new HttpError(404, "Alert not found");
  return a;
}

export async function acknowledgeAlert(env: Env, id: string, actor: string): Promise<Alert> {
  const a = await requireAlert(env, id);
  if (a.status === "resolved") return a;
  const t = Date.now();
  await env.DB.prepare(
    "UPDATE alerts SET status = 'acknowledged', acknowledged_at = COALESCE(acknowledged_at, ?), snoozed_until = NULL, updated_at = ? WHERE id = ?",
  )
    .bind(t, t, id)
    .run();
  if (a.status !== "acknowledged" || a.snoozed_until) await addEvent(env, id, "acknowledged", "Acknowledged", actor, t);
  return (await getAlert(env, id))!;
}

export async function unacknowledgeAlert(env: Env, id: string, actor: string): Promise<Alert> {
  const a = await requireAlert(env, id);
  if (a.status !== "acknowledged") return a;
  const t = Date.now();
  await env.DB.prepare(
    "UPDATE alerts SET status = 'triggered', acknowledged_at = NULL, snoozed_until = NULL, last_notified_at = ?, updated_at = ? WHERE id = ?",
  )
    .bind(t, t, id)
    .run();
  await addEvent(env, id, "unacknowledged", "Returned to triggered", actor, t);
  return (await getAlert(env, id))!;
}

export async function resolveAlert(env: Env, id: string, actor: string, note?: string): Promise<Alert> {
  const a = await requireAlert(env, id);
  if (a.status === "resolved") return a;
  const t = Date.now();
  await env.DB.prepare(
    "UPDATE alerts SET status = 'resolved', resolved_at = ?, snoozed_until = NULL, updated_at = ? WHERE id = ?",
  )
    .bind(t, t, id)
    .run();
  await addEvent(env, id, "resolved", note ? `Resolved: ${note}` : "Resolved", actor, t);
  const resolved = (await getAlert(env, id))!;
  // Only tell the phone if it was ever told about the alert in the first place.
  if (a.notify_count > 0) await notifyAlert(env, resolved, "resolve");
  return resolved;
}

export async function resolveByDedup(env: Env, dedupKey: string, actor: string, note?: string): Promise<Alert | null> {
  const a = await getOpenAlertByDedup(env, dedupKey);
  if (!a) return null;
  return resolveAlert(env, a.id, actor, note);
}

export async function acknowledgeByDedup(env: Env, dedupKey: string, actor: string): Promise<Alert | null> {
  const a = await getOpenAlertByDedup(env, dedupKey);
  if (!a) return null;
  return acknowledgeAlert(env, a.id, actor);
}

export async function snoozeAlert(env: Env, id: string, minutes: number, actor: string): Promise<Alert> {
  const a = await requireAlert(env, id);
  if (a.status === "resolved") throw new HttpError(409, "Cannot snooze a resolved alert");
  const t = Date.now();
  const until = t + minutes * 60_000;
  await env.DB.prepare(
    "UPDATE alerts SET status = 'acknowledged', acknowledged_at = COALESCE(acknowledged_at, ?), snoozed_until = ?, updated_at = ? WHERE id = ?",
  )
    .bind(t, until, t, id)
    .run();
  await addEvent(env, id, "snoozed", `Snoozed for ${minutes} min`, actor, t);
  return (await getAlert(env, id))!;
}

export async function addNote(env: Env, id: string, message: string, actor: string): Promise<void> {
  await requireAlert(env, id);
  await addEvent(env, id, "note", message, actor);
}

/** Cron: re-page un-acked alerts, retry throttled first pages, and wake snoozed alerts. */
export async function runEscalations(env: Env): Promise<{ repeated: number; unsnoozed: number; retried: number }> {
  const settings = await getSettings(env);
  const t = Date.now();
  let repeated = 0;
  let unsnoozed = 0;
  let retried = 0;

  // 1. Snoozes that have expired -> back to triggered and page again.
  const { results: snoozed } = await env.DB.prepare(
    "SELECT id FROM alerts WHERE status = 'acknowledged' AND snoozed_until IS NOT NULL AND snoozed_until <= ?",
  )
    .bind(t)
    .all<{ id: string }>();
  for (const { id } of snoozed) {
    await env.DB.prepare(
      "UPDATE alerts SET status = 'triggered', acknowledged_at = NULL, snoozed_until = NULL, updated_at = ? WHERE id = ?",
    )
      .bind(t, id)
      .run();
    await addEvent(env, id, "unsnoozed", "Snooze expired — paging again", "system", t);
    const a = await getAlert(env, id);
    if (a && !a.silenced) {
      await notifyAlert(env, a, "unsnooze", settings);
      unsnoozed++;
    }
  }

  // 2. First pages that never went out (storm protection) – retry.
  const { results: pending } = await env.DB.prepare(
    "SELECT id FROM alerts WHERE status = 'triggered' AND silenced = 0 AND last_notified_at IS NULL ORDER BY created_at LIMIT 20",
  ).all<{ id: string }>();
  for (const { id } of pending) {
    const a = await getAlert(env, id);
    if (a) {
      await notifyAlert(env, a, "trigger", settings);
      retried++;
    }
  }

  // 3. Repeat pages for un-acknowledged alerts.
  const esc = settings.escalation;
  if (esc.enabled && esc.severities.length > 0 && esc.repeat_interval_minutes > 0) {
    const placeholders = esc.severities.map(() => "?").join(",");
    const cutoff = t - esc.repeat_interval_minutes * 60_000 + 5_000; // small slack for cron jitter
    const maxCount = esc.max_repeats > 0 ? esc.max_repeats + 1 : Number.MAX_SAFE_INTEGER;
    const { results: due } = await env.DB.prepare(
      `SELECT id FROM alerts
       WHERE status = 'triggered' AND silenced = 0 AND last_notified_at IS NOT NULL AND last_notified_at <= ?
         AND notify_count < ? AND severity IN (${placeholders})
       ORDER BY created_at LIMIT 50`,
    )
      .bind(cutoff, maxCount, ...esc.severities)
      .all<{ id: string }>();
    for (const { id } of due) {
      const a = await getAlert(env, id);
      if (!a) continue;
      // Alerts that were downgraded to passive by quiet hours are not re-paged.
      if (deliveryFor(a, settings, t).quiet) continue;
      await notifyAlert(env, a, "repeat", settings);
      repeated++;
    }
  }
  return { repeated, unsnoozed, retried };
}
