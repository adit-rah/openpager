import { resolveByDedup, triggerAlert } from "./alerts";
import { analyticsEngineValue, customGraphqlValue, workerMetric, zoneMetric, type WorkerMetric, type ZoneMetric } from "./cloudflare";
import { rowToMonitor } from "./db";
import { MONITOR_TYPES, type Env, type Monitor, type MonitorType } from "./types";
import {
  COMPARATORS,
  HttpError,
  clampInt,
  compare,
  formatNumber,
  isSeverity,
  newId,
  randomToken,
  str,
  type Comparator,
} from "./util";

export interface CheckResult {
  ok: boolean;
  message: string;
  value?: number;
}

export function monitorDedupKey(id: string): string {
  return `monitor:${id}`;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function requireString(cfg: Record<string, unknown>, key: string): string {
  const v = cfg[key];
  if (typeof v !== "string" || !v.trim()) throw new HttpError(400, `config.${key} is required`);
  return v.trim();
}

function thresholdConfig(cfg: Record<string, unknown>) {
  const comparator = (cfg.comparator ?? ">") as Comparator;
  if (!COMPARATORS.includes(comparator)) throw new HttpError(400, `config.comparator must be one of ${COMPARATORS.join(" ")}`);
  const threshold = Number(cfg.threshold);
  if (!Number.isFinite(threshold)) throw new HttpError(400, "config.threshold must be a number");
  return { comparator, threshold, window_minutes: clampInt(cfg.window_minutes, 1, 1440, 5) };
}

/** Validate and normalise a monitor's type-specific config. */
export function validateConfig(type: MonitorType, raw: unknown): Record<string, unknown> {
  const cfg = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  switch (type) {
    case "http": {
      const url = requireString(cfg, "url");
      try {
        const u = new URL(url);
        if (!/^https?:$/.test(u.protocol)) throw new Error();
      } catch {
        throw new HttpError(400, "config.url must be a valid http(s) URL");
      }
      const method = (str(cfg.method) ?? "GET").toUpperCase();
      if (!["GET", "HEAD", "POST", "PUT", "OPTIONS"].includes(method)) throw new HttpError(400, "config.method is invalid");
      const headers = cfg.headers && typeof cfg.headers === "object" ? (cfg.headers as Record<string, string>) : {};
      return {
        url,
        method,
        headers,
        body: str(cfg.body) ?? null,
        expected_status: str(cfg.expected_status) ?? "2xx",
        timeout_ms: clampInt(cfg.timeout_ms, 1000, 30000, 10000),
        keyword: str(cfg.keyword) ?? null,
        keyword_absent: Boolean(cfg.keyword_absent),
        max_latency_ms: cfg.max_latency_ms ? clampInt(cfg.max_latency_ms, 1, 60000, 0) : null,
      };
    }
    case "heartbeat":
      return { grace_seconds: clampInt(cfg.grace_seconds, 0, 86400, 60) };
    case "cf_worker": {
      const metric = (cfg.metric ?? "errors") as WorkerMetric;
      if (!["errors", "error_rate", "requests", "cpu_p99_ms"].includes(metric)) throw new HttpError(400, "config.metric is invalid");
      return { script_name: requireString(cfg, "script_name"), metric, account_id: str(cfg.account_id) ?? null, ...thresholdConfig(cfg) };
    }
    case "cf_zone_http": {
      const metric = (cfg.metric ?? "5xx_rate") as ZoneMetric;
      if (!["requests", "5xx_count", "5xx_rate", "4xx_count", "4xx_rate"].includes(metric)) throw new HttpError(400, "config.metric is invalid");
      return { zone_tag: requireString(cfg, "zone_tag"), metric, ...thresholdConfig(cfg) };
    }
    case "cf_analytics_engine":
      return { sql: requireString(cfg, "sql"), account_id: str(cfg.account_id) ?? null, ...thresholdConfig(cfg) };
    case "cf_graphql":
      return {
        query: requireString(cfg, "query"),
        variables: cfg.variables && typeof cfg.variables === "object" ? cfg.variables : {},
        value_path: requireString(cfg, "value_path"),
        account_id: str(cfg.account_id) ?? null,
        ...thresholdConfig(cfg),
      };
  }
}

export interface MonitorInput {
  name?: unknown;
  type?: unknown;
  config?: unknown;
  enabled?: unknown;
  interval_seconds?: unknown;
  failure_threshold?: unknown;
  recovery_threshold?: unknown;
  severity?: unknown;
  service?: unknown;
  auto_resolve?: unknown;
}

export async function createMonitor(env: Env, input: MonitorInput): Promise<Monitor> {
  const type = input.type as MonitorType;
  if (!MONITOR_TYPES.includes(type)) throw new HttpError(400, `type must be one of ${MONITOR_TYPES.join(", ")}`);
  const name = str(input.name, 200);
  if (!name) throw new HttpError(400, "name is required");
  const config = validateConfig(type, input.config);
  const t = Date.now();
  const id = newId();
  const severity = isSeverity(input.severity) ? input.severity : "high";
  await env.DB.prepare(
    `INSERT INTO monitors (id, name, type, config, enabled, interval_seconds, failure_threshold, recovery_threshold,
       severity, service, auto_resolve, heartbeat_token, last_heartbeat_at, next_check_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      name,
      type,
      JSON.stringify(config),
      input.enabled === false ? 0 : 1,
      clampInt(input.interval_seconds, 60, 86400 * 7, type === "heartbeat" ? 3600 : 60),
      clampInt(input.failure_threshold, 1, 100, type === "heartbeat" ? 1 : 2),
      clampInt(input.recovery_threshold, 1, 100, 1),
      severity,
      str(input.service, 200) || null,
      input.auto_resolve === false ? 0 : 1,
      type === "heartbeat" ? randomToken(18) : null,
      // A new heartbeat monitor starts its first period now.
      type === "heartbeat" ? t : null,
      0,
      t,
      t,
    )
    .run();
  return (await getMonitor(env, id))!;
}

export async function updateMonitor(env: Env, id: string, input: MonitorInput): Promise<Monitor> {
  const m = await getMonitor(env, id);
  if (!m) throw new HttpError(404, "Monitor not found");
  const config = input.config !== undefined ? validateConfig(m.type, { ...m.config, ...(input.config as object) }) : m.config;
  const enabled = input.enabled === undefined ? m.enabled : Boolean(input.enabled);
  await env.DB.prepare(
    `UPDATE monitors SET name = ?, config = ?, enabled = ?, interval_seconds = ?, failure_threshold = ?, recovery_threshold = ?,
       severity = ?, service = ?, auto_resolve = ?, next_check_at = 0, updated_at = ?,
       last_heartbeat_at = CASE WHEN type = 'heartbeat' AND ? = 1 AND enabled = 0 THEN ? ELSE last_heartbeat_at END
     WHERE id = ?`,
  )
    .bind(
      str(input.name, 200) ?? m.name,
      JSON.stringify(config),
      enabled ? 1 : 0,
      clampInt(input.interval_seconds, 60, 86400 * 7, m.interval_seconds),
      clampInt(input.failure_threshold, 1, 100, m.failure_threshold),
      clampInt(input.recovery_threshold, 1, 100, m.recovery_threshold),
      isSeverity(input.severity) ? input.severity : m.severity,
      input.service === undefined ? m.service : str(input.service, 200) || null,
      input.auto_resolve === undefined ? (m.auto_resolve ? 1 : 0) : input.auto_resolve ? 1 : 0,
      Date.now(),
      enabled ? 1 : 0,
      Date.now(),
      id,
    )
    .run();
  if (!enabled && m.enabled) {
    // Disabling a monitor clears its alert.
    await resolveByDedup(env, monitorDedupKey(id), "system", "Monitor disabled");
    await env.DB.prepare("UPDATE monitors SET state = 'unknown', consecutive_failures = 0, consecutive_successes = 0 WHERE id = ?")
      .bind(id)
      .run();
  }
  return (await getMonitor(env, id))!;
}

export async function deleteMonitor(env: Env, id: string): Promise<void> {
  await resolveByDedup(env, monitorDedupKey(id), "system", "Monitor deleted");
  await env.DB.prepare("DELETE FROM monitors WHERE id = ?").bind(id).run();
}

export async function getMonitor(env: Env, id: string): Promise<Monitor | null> {
  const r = await env.DB.prepare("SELECT * FROM monitors WHERE id = ?").bind(id).first();
  return r ? rowToMonitor(r) : null;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

function statusMatches(expected: string, status: number): boolean {
  return expected
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .some((part) => {
      if (/^\dxx$/.test(part)) return Math.floor(status / 100) === Number(part[0]);
      const range = /^(\d{3})-(\d{3})$/.exec(part);
      if (range) return status >= Number(range[1]) && status <= Number(range[2]);
      return Number(part) === status;
    });
}

async function checkHttp(cfg: Record<string, unknown>): Promise<CheckResult> {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Number(cfg.timeout_ms) || 10000);
  try {
    const res = await fetch(cfg.url as string, {
      method: cfg.method as string,
      headers: { "user-agent": "OpenPager-Monitor/1.0", ...((cfg.headers as Record<string, string>) ?? {}) },
      body: cfg.body && cfg.method !== "GET" && cfg.method !== "HEAD" ? (cfg.body as string) : undefined,
      signal: ctrl.signal,
      redirect: "follow",
    });
    const needsBody = Boolean(cfg.keyword);
    const text = needsBody ? await res.text() : (await res.body?.cancel(), "");
    const latency = Date.now() - started;
    if (!statusMatches(String(cfg.expected_status ?? "2xx"), res.status)) {
      return { ok: false, value: latency, message: `HTTP ${res.status} (expected ${cfg.expected_status}) in ${latency} ms` };
    }
    if (cfg.keyword) {
      const found = text.includes(cfg.keyword as string);
      if (cfg.keyword_absent ? found : !found) {
        return {
          ok: false,
          value: latency,
          message: cfg.keyword_absent ? `Response contains "${cfg.keyword}"` : `Response is missing "${cfg.keyword}"`,
        };
      }
    }
    if (cfg.max_latency_ms && latency > Number(cfg.max_latency_ms)) {
      return { ok: false, value: latency, message: `Slow response: ${latency} ms (max ${cfg.max_latency_ms} ms)` };
    }
    return { ok: true, value: latency, message: `HTTP ${res.status} in ${latency} ms` };
  } catch (err) {
    const latency = Date.now() - started;
    const msg = ctrl.signal.aborted ? `Timed out after ${cfg.timeout_ms} ms` : `Request failed: ${String(err).slice(0, 200)}`;
    return { ok: false, value: latency, message: msg };
  } finally {
    clearTimeout(timer);
  }
}

function thresholdResult(label: string, value: number, cfg: Record<string, unknown>): CheckResult {
  const op = cfg.comparator as Comparator;
  const threshold = Number(cfg.threshold);
  const breached = compare(value, op, threshold);
  const unit = label.endsWith("rate") ? "%" : "";
  return {
    ok: !breached,
    value,
    message: `${label} = ${formatNumber(value)}${unit} (alert when ${op} ${formatNumber(threshold)}${unit}) over last ${cfg.window_minutes}m`,
  };
}

function accountFor(env: Env, cfg: Record<string, unknown>): string {
  const id = (cfg.account_id as string | null) || env.CF_ACCOUNT_ID;
  if (!id) throw new Error("No Cloudflare account id: set CF_ACCOUNT_ID or config.account_id");
  return id;
}

export async function runCheck(env: Env, m: Monitor): Promise<CheckResult> {
  const cfg = m.config;
  try {
    switch (m.type) {
      case "http":
        return await checkHttp(cfg);
      case "cf_worker": {
        const v = await workerMetric(env, accountFor(env, cfg), cfg.script_name as string, cfg.metric as WorkerMetric, Number(cfg.window_minutes));
        return thresholdResult(`${cfg.script_name} ${cfg.metric}`, v, cfg);
      }
      case "cf_zone_http": {
        const v = await zoneMetric(env, cfg.zone_tag as string, cfg.metric as ZoneMetric, Number(cfg.window_minutes));
        return thresholdResult(String(cfg.metric), v, cfg);
      }
      case "cf_analytics_engine": {
        const v = await analyticsEngineValue(env, accountFor(env, cfg), cfg.sql as string);
        return thresholdResult("value", v, cfg);
      }
      case "cf_graphql": {
        const v = await customGraphqlValue(
          env,
          cfg.query as string,
          (cfg.variables as Record<string, unknown>) ?? {},
          cfg.value_path as string,
          Number(cfg.window_minutes),
          (cfg.account_id as string | null) || env.CF_ACCOUNT_ID || "",
        );
        return thresholdResult("value", v, cfg);
      }
      case "heartbeat":
        return heartbeatStatus(m, Date.now());
    }
  } catch (err) {
    return { ok: false, message: `Check error: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500) };
  }
}

export function heartbeatStatus(m: Monitor, t: number): CheckResult {
  const grace = Number(m.config.grace_seconds ?? 60) * 1000;
  const last = m.last_heartbeat_at ?? m.created_at;
  const deadline = last + m.interval_seconds * 1000 + grace;
  const ago = Math.round((t - last) / 60000);
  if (t > deadline) {
    return { ok: false, message: `No heartbeat for ${ago} min (expected every ${Math.round(m.interval_seconds / 60)} min)` };
  }
  return { ok: true, message: m.last_heartbeat_at ? `Last heartbeat ${ago} min ago` : "Waiting for first heartbeat" };
}

/** Apply a check result to the monitor's state machine, triggering/resolving its alert on transitions. */
export async function applyResult(env: Env, m: Monitor, r: CheckResult, opts: { force?: boolean } = {}): Promise<Monitor> {
  const t = Date.now();
  const failures = r.ok ? 0 : m.consecutive_failures + 1;
  const successes = r.ok ? m.consecutive_successes + 1 : 0;
  let state = m.state;

  if (!r.ok && (failures >= m.failure_threshold || opts.force) && m.state !== "failing") {
    state = "failing";
    await triggerAlert(
      env,
      {
        dedup_key: monitorDedupKey(m.id),
        title: `${m.name} is failing`,
        body: r.message,
        severity: m.severity,
        source: `monitor:${m.type}`,
        service: m.service,
        monitor_id: m.id,
        links: m.type === "http" ? [{ label: "Open URL", url: String(m.config.url) }] : [],
        details: { monitor_type: m.type, value: r.value ?? null, consecutive_failures: failures },
      },
      "monitor",
    );
  } else if (r.ok && m.state === "failing" && successes >= m.recovery_threshold) {
    state = "ok";
    if (m.auto_resolve) await resolveByDedup(env, monitorDedupKey(m.id), "monitor", `Recovered: ${r.message}`);
  } else if (r.ok && m.state === "unknown") {
    state = "ok";
  }

  const nextCheck = m.type === "heartbeat" ? 0 : t + m.interval_seconds * 1000 - 5_000;
  await env.DB.prepare(
    `UPDATE monitors SET state = ?, consecutive_failures = ?, consecutive_successes = ?, last_checked_at = ?,
       next_check_at = ?, last_value = ?, last_message = ? WHERE id = ?`,
  )
    .bind(state, failures, successes, t, nextCheck, r.value ?? null, r.message, m.id)
    .run();
  return (await getMonitor(env, m.id))!;
}

/** Cron: run every monitor that is due. */
export async function runDueMonitors(env: Env): Promise<number> {
  const t = Date.now();
  const { results } = await env.DB.prepare(
    "SELECT * FROM monitors WHERE enabled = 1 AND (type = 'heartbeat' OR next_check_at <= ?) ORDER BY next_check_at LIMIT 40",
  )
    .bind(t)
    .all();
  const monitors = results.map(rowToMonitor);
  await Promise.allSettled(
    monitors.map(async (m) => {
      const r = await runCheck(env, m);
      if (m.type === "heartbeat") {
        // Only a real ping recovers a failing heartbeat (it may have been failed explicitly via /fail).
        if (m.state === "failing") return;
        // Nothing changed – skip the write.
        if (r.ok && m.state === "ok") return;
      }
      await applyResult(env, m, r);
    }),
  );
  return monitors.length;
}

/** Record a heartbeat ping. `fail` explicitly reports a failure (e.g. a cron job exited non-zero). */
export async function recordHeartbeat(env: Env, token: string, fail: boolean, message?: string): Promise<Monitor> {
  const r = await env.DB.prepare("SELECT * FROM monitors WHERE heartbeat_token = ? AND type = 'heartbeat'").bind(token).first();
  if (!r) throw new HttpError(404, "Unknown heartbeat");
  const m = rowToMonitor(r);
  const t = Date.now();
  if (!m.enabled) return m;
  if (fail) {
    return applyResult(env, m, { ok: false, message: message ? `Reported failure: ${message}` : "Job reported failure" }, { force: true });
  }
  await env.DB.prepare("UPDATE monitors SET last_heartbeat_at = ? WHERE id = ?").bind(t, m.id).run();
  return applyResult(env, { ...m, last_heartbeat_at: t }, { ok: true, message: message ? `Heartbeat: ${message}` : "Heartbeat received" });
}
