import {
  acknowledgeAlert,
  addNote,
  resolveAlert,
  runEscalations,
  snoozeAlert,
  triggerAlert,
  unacknowledgeAlert,
} from "./alerts";
import { isValidPushKey } from "../../shared/crypto";
import { pushMode } from "./push";
import { requireAdmin, requireIngest } from "./auth";
import { getAlert, getSettings, rowToAlert, rowToDevice, rowToEvent, rowToIntegrationKey, rowToMonitor, rowToSilence, saveSettings } from "./db";
import {
  parseAlertmanager,
  parseCloudflare,
  parseNative,
  parsePagerDuty,
  processEvents,
  type IngestDefaults,
  type InboundEvent,
} from "./integrations";
import {
  applyResult,
  createMonitor,
  deleteMonitor,
  getMonitor,
  heartbeatStatus,
  recordHeartbeat,
  runCheck,
  runDueMonitors,
  updateMonitor,
} from "./monitors";
import { Router } from "./router";
import { applySettingsPatch } from "./settings";
import { ALERT_STATUSES, type Device, type Env, type Monitor, type SilenceMatcher } from "./types";
import { HttpError, clampInt, isSeverity, json, newId, randomToken, readJson, sha256Hex, str } from "./util";

const VERSION = "0.1.0";

const router = new Router<Env>();

// ---------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------

router.get("/", () => json({ name: "OpenPager", version: VERSION, ok: true }));
router.get("/health", () => json({ ok: true }));

async function heartbeat(req: Request, env: Env, params: Record<string, string>, fail: boolean) {
  let message: string | undefined;
  if (req.method === "POST") message = str((await req.text()).trim(), 500) || undefined;
  message ??= new URL(req.url).searchParams.get("msg") ?? undefined;
  const m = await recordHeartbeat(env, params.token, fail, message);
  return json({ ok: true, monitor: m.name, state: m.state });
}
for (const method of ["GET", "POST", "HEAD"] as const) {
  router.on(method, "/v1/heartbeat/:token", (req, env, p) => heartbeat(req, env, p, false));
  router.on(method, "/v1/heartbeat/:token/fail", (req, env, p) => heartbeat(req, env, p, true));
}

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

type Parser = (body: unknown, d: IngestDefaults) => InboundEvent[];

function ingest(parser: Parser, opts: { pagerDutyResponse?: boolean } = {}) {
  return async (req: Request, env: Env) => {
    const body = await readJson<unknown>(req);
    const routingKey = (body && typeof body === "object" && "routing_key" in body ? (body as { routing_key?: string }).routing_key : null) ?? null;
    const auth = await requireIngest(req, env, routingKey);
    const url = new URL(req.url);
    const qsSeverity = url.searchParams.get("severity");
    const defaults: IngestDefaults = {
      severity: isSeverity(qsSeverity) ? qsSeverity : (auth.key?.default_severity ?? "high"),
      service: url.searchParams.get("service") ?? auth.key?.default_service ?? null,
      actor: auth.name,
    };
    const events = parser(body, defaults);
    const results = await processEvents(env, events, auth.name);
    if (opts.pagerDutyResponse) {
      return json({ status: "success", message: "Event processed", dedup_key: results[0]?.dedup_key ?? null }, 202);
    }
    return json({ ok: true, results }, 202);
  };
}

router.post("/v1/events", ingest(parseNative));
router.post("/v1/integrations/cloudflare", ingest(parseCloudflare));
router.post("/v1/integrations/alertmanager", ingest(parseAlertmanager));
router.post("/v1/integrations/grafana", ingest(parseAlertmanager));
router.post("/v1/integrations/pagerduty", ingest(parsePagerDuty, { pagerDutyResponse: true }));
router.post("/v2/enqueue", ingest(parsePagerDuty, { pagerDutyResponse: true }));

// ---------------------------------------------------------------------------
// Admin API (used by the iOS app)
// ---------------------------------------------------------------------------

const admin = router.group((req, env) => requireAdmin(req, env));

admin.get("/v1/config", (req, env) =>
  json({
    version: VERSION,
    base_url: new URL(req.url).origin,
    push_mode: pushMode(env),
    push_configured: pushMode(env) !== "none",
    // Only meaningful in direct mode, where it must equal the app's bundle id.
    apns_bundle_id: pushMode(env) === "direct" ? (env.APNS_BUNDLE_ID ?? null) : null,
    relay_url: pushMode(env) === "relay" ? (env.RELAY_URL ?? null) : null,
    cloudflare_api_configured: Boolean(env.CF_API_TOKEN),
    cloudflare_account_id: env.CF_ACCOUNT_ID || null,
  }),
);

admin.get("/v1/summary", async (_req, env) => {
  const r = await env.DB.prepare(
    `SELECT
       SUM(CASE WHEN status = 'triggered' THEN 1 ELSE 0 END) AS triggered,
       SUM(CASE WHEN status = 'acknowledged' THEN 1 ELSE 0 END) AS acknowledged
     FROM alerts WHERE status != 'resolved'`,
  ).first<{ triggered: number | null; acknowledged: number | null }>();
  const m = await env.DB.prepare(
    "SELECT SUM(CASE WHEN state = 'failing' THEN 1 ELSE 0 END) AS failing, COUNT(*) AS total FROM monitors WHERE enabled = 1",
  ).first<{ failing: number | null; total: number }>();
  return json({
    triggered: Number(r?.triggered ?? 0),
    acknowledged: Number(r?.acknowledged ?? 0),
    monitors_failing: Number(m?.failing ?? 0),
    monitors_total: Number(m?.total ?? 0),
  });
});

// Devices ------------------------------------------------------------------

/** Never return the APNs token or the push key. */
function presentDevice({ token, push_key, ...d }: Device) {
  return { ...d, token_suffix: token.slice(-8), encrypted: Boolean(push_key) };
}

admin.get("/v1/devices", async (_req, env) => {
  const { results } = await env.DB.prepare("SELECT * FROM devices ORDER BY created_at").all();
  return json({ devices: results.map(rowToDevice).map(presentDevice) });
});

admin.post("/v1/devices", async (req, env) => {
  const b = await readJson(req);
  const token = str(b.token, 200);
  if (!token || !/^[0-9a-fA-F]{32,200}$/.test(token)) throw new HttpError(400, "token must be the hex APNs device token");
  const environment = b.environment === "sandbox" ? "sandbox" : "production";
  const name = str(b.name, 100) ?? "iPhone";
  if (b.push_key !== undefined && b.push_key !== null && !isValidPushKey(b.push_key)) {
    throw new HttpError(400, "push_key must be a base64-encoded 32-byte key");
  }
  const pushKey = (b.push_key as string | undefined) ?? null;
  const t = Date.now();
  await env.DB.prepare(
    `INSERT INTO devices (id, token, name, environment, enabled, created_at, last_seen_at, push_key)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?)
     ON CONFLICT(token) DO UPDATE SET name = excluded.name, environment = excluded.environment,
       enabled = 1, last_seen_at = excluded.last_seen_at, last_error = NULL, push_key = excluded.push_key`,
  )
    .bind(newId(), token.toLowerCase(), name, environment, t, t, pushKey)
    .run();
  const d = await env.DB.prepare("SELECT * FROM devices WHERE token = ?").bind(token.toLowerCase()).first();
  return json({ device: presentDevice(rowToDevice(d!)) });
});

admin.patch("/v1/devices/:id", async (req, env, p) => {
  const b = await readJson(req);
  const r = await env.DB.prepare("SELECT * FROM devices WHERE id = ?").bind(p.id).first();
  if (!r) throw new HttpError(404, "Device not found");
  const d = rowToDevice(r);
  await env.DB.prepare("UPDATE devices SET name = ?, enabled = ? WHERE id = ?")
    .bind(str(b.name, 100) ?? d.name, b.enabled === undefined ? (d.enabled ? 1 : 0) : b.enabled ? 1 : 0, p.id)
    .run();
  return json({ ok: true });
});

admin.delete("/v1/devices/:id", async (_req, env, p) => {
  await env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(p.id).run();
  return json({ ok: true });
});

// Alerts -------------------------------------------------------------------

admin.get("/v1/alerts", async (req, env) => {
  const url = new URL(req.url);
  const status = url.searchParams.get("status") ?? "open";
  const limit = clampInt(url.searchParams.get("limit"), 1, 200, 50);
  const before = Number(url.searchParams.get("before") ?? 0) || Number.MAX_SAFE_INTEGER;
  const q = url.searchParams.get("q");
  const where: string[] = ["created_at < ?"];
  const binds: unknown[] = [before];
  if (status === "open") where.push("status != 'resolved'");
  else if ((ALERT_STATUSES as readonly string[]).includes(status)) {
    where.push("status = ?");
    binds.push(status);
  } else if (status !== "all") throw new HttpError(400, "status must be open, all, triggered, acknowledged or resolved");
  if (q) {
    where.push("(title LIKE ? OR body LIKE ? OR service LIKE ?)");
    binds.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const { results } = await env.DB.prepare(
    `SELECT * FROM alerts WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(...binds, limit + 1)
    .all();
  const alerts = results.slice(0, limit).map(rowToAlert);
  return json({ alerts, next_before: results.length > limit ? alerts[alerts.length - 1].created_at : null });
});

admin.post("/v1/alerts", async (req, env) => {
  const events = parseNative(await readJson(req), { severity: "high", service: null, actor: "admin" });
  return json({ ok: true, results: await processEvents(env, events, "admin") }, 201);
});

admin.post("/v1/alerts/acknowledge-all", async (_req, env) => {
  const { results } = await env.DB.prepare("SELECT id FROM alerts WHERE status = 'triggered'").all<{ id: string }>();
  for (const { id } of results) await acknowledgeAlert(env, id, "admin");
  return json({ ok: true, acknowledged: results.length });
});

admin.get("/v1/alerts/:id", async (_req, env, p) => {
  const alert = await getAlert(env, p.id);
  if (!alert) throw new HttpError(404, "Alert not found");
  const { results } = await env.DB.prepare("SELECT * FROM alert_events WHERE alert_id = ? ORDER BY created_at, id").bind(p.id).all();
  return json({ alert, events: results.map(rowToEvent) });
});

admin.post("/v1/alerts/:id/acknowledge", async (_req, env, p) => json({ alert: await acknowledgeAlert(env, p.id, "admin") }));
admin.post("/v1/alerts/:id/unacknowledge", async (_req, env, p) => json({ alert: await unacknowledgeAlert(env, p.id, "admin") }));
admin.post("/v1/alerts/:id/resolve", async (req, env, p) => {
  const b = await readJson(req);
  return json({ alert: await resolveAlert(env, p.id, "admin", str(b.note, 1000)) });
});
admin.post("/v1/alerts/:id/snooze", async (req, env, p) => {
  const b = await readJson(req);
  return json({ alert: await snoozeAlert(env, p.id, clampInt(b.minutes, 1, 7 * 24 * 60, 30), "admin") });
});
admin.post("/v1/alerts/:id/notes", async (req, env, p) => {
  const b = await readJson(req);
  const message = str(b.message, 2000);
  if (!message) throw new HttpError(400, "message is required");
  await addNote(env, p.id, message, "admin");
  return json({ ok: true });
});

admin.post("/v1/test", async (req, env) => {
  const b = await readJson(req);
  const severity = isSeverity(b.severity) ? b.severity : "critical";
  const { alert } = await triggerAlert(
    env,
    {
      dedup_key: `test:${newId()}`,
      title: str(b.title, 200) ?? "Test page",
      body: "If you can read this, OpenPager can reach your phone. Acknowledge it to stop re-paging.",
      severity,
      source: "test",
      service: "openpager",
    },
    "admin",
  );
  const { results } = await env.DB.prepare("SELECT * FROM alert_events WHERE alert_id = ? ORDER BY id").bind(alert.id).all();
  return json({ alert, events: results.map(rowToEvent) }, 201);
});

// Monitors -----------------------------------------------------------------

function presentMonitor(req: Request, m: Monitor) {
  const origin = new URL(req.url).origin;
  return {
    ...m,
    heartbeat_url: m.heartbeat_token ? `${origin}/v1/heartbeat/${m.heartbeat_token}` : null,
  };
}

admin.get("/v1/monitors", async (req, env) => {
  const { results } = await env.DB.prepare("SELECT * FROM monitors ORDER BY name COLLATE NOCASE").all();
  return json({ monitors: results.map(rowToMonitor).map((m) => presentMonitor(req, m)) });
});
admin.post("/v1/monitors", async (req, env) => json({ monitor: presentMonitor(req, await createMonitor(env, await readJson(req))) }, 201));
admin.get("/v1/monitors/:id", async (req, env, p) => {
  const m = await getMonitor(env, p.id);
  if (!m) throw new HttpError(404, "Monitor not found");
  return json({ monitor: presentMonitor(req, m) });
});
admin.patch("/v1/monitors/:id", async (req, env, p) => json({ monitor: presentMonitor(req, await updateMonitor(env, p.id, await readJson(req))) }));
admin.delete("/v1/monitors/:id", async (_req, env, p) => {
  await deleteMonitor(env, p.id);
  return json({ ok: true });
});
admin.post("/v1/monitors/:id/run", async (req, env, p) => {
  const m = await getMonitor(env, p.id);
  if (!m) throw new HttpError(404, "Monitor not found");
  if (m.type === "heartbeat") {
    // Report status only – a heartbeat is recovered by a ping, not by checking.
    return json({ result: heartbeatStatus(m, Date.now()), monitor: presentMonitor(req, m) });
  }
  const result = await runCheck(env, m);
  const updated = m.enabled ? await applyResult(env, m, result) : m;
  return json({ result, monitor: presentMonitor(req, updated) });
});

// Silences (maintenance windows) --------------------------------------------

admin.get("/v1/silences", async (_req, env) => {
  const { results } = await env.DB.prepare("SELECT * FROM silences WHERE ends_at > ? ORDER BY starts_at").bind(Date.now()).all();
  return json({ silences: results.map(rowToSilence) });
});
admin.post("/v1/silences", async (req, env) => {
  const b = await readJson(req);
  const t = Date.now();
  const starts = Number(b.starts_at ?? t) || t;
  const ends = Number(b.ends_at) || (b.duration_minutes ? starts + clampInt(b.duration_minutes, 1, 60 * 24 * 30, 60) * 60_000 : 0);
  if (!ends || ends <= starts) throw new HttpError(400, "Provide ends_at (epoch ms) or duration_minutes");
  const raw = (b.matcher && typeof b.matcher === "object" ? b.matcher : {}) as Record<string, unknown>;
  const matcher: SilenceMatcher = {};
  for (const k of ["service", "source", "monitor_id", "title_contains"] as const) {
    const v = str(raw[k], 200);
    if (v) matcher[k] = v;
  }
  if (isSeverity(raw.severity)) matcher.severity = raw.severity;
  const id = newId();
  await env.DB.prepare("INSERT INTO silences (id, comment, matcher, starts_at, ends_at, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, str(b.comment, 500) ?? "", JSON.stringify(matcher), starts, ends, t)
    .run();
  const r = await env.DB.prepare("SELECT * FROM silences WHERE id = ?").bind(id).first();
  return json({ silence: rowToSilence(r!) }, 201);
});
admin.delete("/v1/silences/:id", async (_req, env, p) => {
  await env.DB.prepare("DELETE FROM silences WHERE id = ?").bind(p.id).run();
  return json({ ok: true });
});

// Integration keys -----------------------------------------------------------

admin.get("/v1/integration-keys", async (_req, env) => {
  const { results } = await env.DB.prepare("SELECT * FROM integration_keys ORDER BY created_at").all();
  return json({ keys: results.map(rowToIntegrationKey) });
});
admin.post("/v1/integration-keys", async (req, env) => {
  const b = await readJson(req);
  const name = str(b.name, 100);
  if (!name) throw new HttpError(400, "name is required");
  const key = `opk_${randomToken(24)}`;
  const id = newId();
  await env.DB.prepare(
    "INSERT INTO integration_keys (id, name, key_hash, key_prefix, default_severity, default_service, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, name, await sha256Hex(key), key.slice(0, 8), isSeverity(b.default_severity) ? b.default_severity : "high", str(b.default_service, 200) ?? null, Date.now())
    .run();
  const r = await env.DB.prepare("SELECT * FROM integration_keys WHERE id = ?").bind(id).first();
  const origin = new URL(req.url).origin;
  // The plaintext key is only ever returned here.
  return json(
    {
      key: rowToIntegrationKey(r!),
      secret: key,
      endpoints: {
        events: `${origin}/v1/events`,
        cloudflare: `${origin}/v1/integrations/cloudflare`,
        alertmanager: `${origin}/v1/integrations/alertmanager`,
        grafana: `${origin}/v1/integrations/grafana`,
        pagerduty: `${origin}/v2/enqueue`,
      },
    },
    201,
  );
});
admin.delete("/v1/integration-keys/:id", async (_req, env, p) => {
  await env.DB.prepare("DELETE FROM integration_keys WHERE id = ?").bind(p.id).run();
  return json({ ok: true });
});

// Settings ---------------------------------------------------------------------

admin.get("/v1/settings", async (_req, env) => json({ settings: await getSettings(env) }));
const putSettings = async (req: Request, env: Env) => {
  const next = applySettingsPatch(await getSettings(env), await readJson(req));
  await saveSettings(env, next);
  return json({ settings: next });
};
admin.put("/v1/settings", putSettings);
admin.patch("/v1/settings", putSettings);

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await router.handle(req, env);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error("Unhandled error", err);
      return json({ error: "Internal error" }, 500);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const monitors = await runDueMonitors(env).catch((e) => (console.error("monitors failed", e), -1));
        const esc = await runEscalations(env).catch((e) => (console.error("escalations failed", e), null));
        // Keep the database tidy: drop resolved alerts older than 90 days.
        await env.DB.prepare("DELETE FROM alerts WHERE status = 'resolved' AND resolved_at < ?")
          .bind(Date.now() - 90 * 24 * 3600 * 1000)
          .run()
          .catch(() => undefined);
        console.log(JSON.stringify({ cron: "ok", monitors, escalations: esc }));
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
