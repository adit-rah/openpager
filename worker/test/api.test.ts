import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ADMIN,
  TOKEN_A,
  TOKEN_B,
  ageAlert,
  call,
  createKey,
  registerDevice,
  resetAll,
  runCron,
  state,
} from "./helpers";

beforeEach(resetAll);

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

describe("auth", () => {
  it("rejects admin calls without the token", async () => {
    expect((await call("GET", "/v1/alerts", undefined, { authorization: "" })).status).toBe(401);
    expect((await call("GET", "/v1/alerts", undefined, { authorization: "Bearer nope-nope-nope-nope" })).status).toBe(401);
    expect((await call("GET", "/v1/alerts")).status).toBe(200);
  });

  it("rejects ingest without a key, accepts integration keys via several headers", async () => {
    const noAuth = await call("POST", "/v1/events", { title: "x" }, { authorization: "" });
    expect(noAuth.status).toBe(401);
    const key = await createKey();
    expect((await call("POST", "/v1/events", { title: "a" }, { authorization: `Bearer ${key}` })).status).toBe(202);
    expect((await call("POST", "/v1/events", { title: "b" }, { authorization: "", "x-openpager-key": key })).status).toBe(202);
    expect((await call("POST", `/v1/events?key=${key}`, { title: "c" }, { authorization: "" })).status).toBe(202);
    // integration keys cannot use the admin API
    expect((await call("GET", "/v1/alerts", undefined, { authorization: `Bearer ${key}` })).status).toBe(401);
  });

  it("public health endpoints work without auth", async () => {
    expect((await call("GET", "/health", undefined, { authorization: "" })).data).toEqual({ ok: true });
    expect((await call("GET", "/nope", undefined, { authorization: "" })).status).toBe(404);
  });
});

describe("push delivery", () => {
  it("sends a test page to every registered device with a valid APNs request", async () => {
    await registerDevice(TOKEN_A);
    await registerDevice(TOKEN_B, "sandbox");
    const r = await call("POST", "/v1/test", { severity: "critical" });
    expect(r.status).toBe(201);
    expect(state.pushes).toHaveLength(2);
    const p = state.pushes[0];
    expect(p.headers["apns-topic"]).toBe("dev.openpager.test");
    expect(p.headers["apns-push-type"]).toBe("alert");
    expect(p.headers["apns-priority"]).toBe("10");
    expect(p.headers["apns-collapse-id"]).toBe(r.data.alert.id);
    // Critical alerts entitlement not enabled -> downgraded to time-sensitive.
    expect(p.body.aps["interruption-level"]).toBe("time-sensitive");
    expect(p.body.aps.sound).toBe("pager.wav");
    expect(p.body.aps.category).toBe("OPENPAGER_ALERT");
    expect(p.body.alert_id).toBe(r.data.alert.id);
    expect(p.body.aps.badge).toBe(1);
    expect(r.data.events.some((e: any) => e.type === "notified" && e.message.includes("2/2"))).toBe(true);
  });

  it("signs a JWT that verifies against the APNs key", async () => {
    await registerDevice();
    await call("POST", "/v1/test", {});
    const jwt = state.pushes[0].headers.authorization.replace(/^bearer /, "");
    const [h, c, s] = jwt.split(".");
    expect(JSON.parse(new TextDecoder().decode(b64urlToBytes(h)))).toEqual({ alg: "ES256", kid: "ABC123DEFG" });
    expect(JSON.parse(new TextDecoder().decode(b64urlToBytes(c))).iss).toBe("TEAM123456");
    const pem = env.TEST_APNS_PUBLIC_KEY.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    const key = await crypto.subtle.importKey(
      "spki",
      Uint8Array.from(atob(pem), (ch) => ch.charCodeAt(0)),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, b64urlToBytes(s), new TextEncoder().encode(`${h}.${c}`));
    expect(ok).toBe(true);
  });

  it("uses true critical alerts once enabled", async () => {
    await registerDevice();
    await call("PATCH", "/v1/settings", { critical_alerts_enabled: true, critical_volume: 0.7 });
    await call("POST", "/v1/test", { severity: "critical" });
    expect(state.pushes[0].body.aps["interruption-level"]).toBe("critical");
    expect(state.pushes[0].body.aps.sound).toEqual({ critical: 1, name: "pager.wav", volume: 0.7 });
  });

  it("disables devices whose token APNs reports as invalid", async () => {
    await registerDevice(TOKEN_A);
    state.apnsResponses.set(TOKEN_A, { status: 410, reason: "Unregistered" });
    await call("POST", "/v1/test", {});
    const devices = (await call("GET", "/v1/devices")).data.devices;
    expect(devices[0].enabled).toBe(false);
    expect(devices[0].last_error).toBe("Unregistered");
    expect(devices[0].token).toBeUndefined();
    // Re-registering (app launch) re-enables it.
    await registerDevice(TOKEN_A);
    expect((await call("GET", "/v1/devices")).data.devices[0].enabled).toBe(true);
  });

  it("validates device tokens", async () => {
    expect((await call("POST", "/v1/devices", { token: "not-hex" })).status).toBe(400);
  });
});

describe("alert lifecycle", () => {
  it("dedups, acknowledges and resolves via the events API", async () => {
    await registerDevice();
    const key = await createKey();
    const ev = { dedup_key: "db-down", title: "DB down", body: "conn refused", severity: "critical", service: "api" };
    const a = await call("POST", "/v1/events", ev, { authorization: `Bearer ${key}` });
    expect(a.status).toBe(202);
    expect(a.data.results[0].created).toBe(true);
    const b = await call("POST", "/v1/events", { ...ev, body: "still down" }, { authorization: `Bearer ${key}` });
    expect(b.data.results[0].created).toBe(false);
    expect(b.data.results[0].alert_id).toBe(a.data.results[0].alert_id);
    expect(state.pushes).toHaveLength(1); // duplicate doesn't page again

    const id = a.data.results[0].alert_id;
    let detail = (await call("GET", `/v1/alerts/${id}`)).data;
    expect(detail.alert.occurrences).toBe(2);
    expect(detail.alert.body).toBe("still down");

    await call("POST", `/v1/alerts/${id}/acknowledge`);
    expect((await call("GET", `/v1/alerts/${id}`)).data.alert.status).toBe("acknowledged");

    await call("POST", "/v1/events", { action: "resolve", dedup_key: "db-down" }, { authorization: `Bearer ${key}` });
    detail = (await call("GET", `/v1/alerts/${id}`)).data;
    expect(detail.alert.status).toBe("resolved");
    expect(detail.events.map((e: any) => e.type)).toEqual(
      expect.arrayContaining(["triggered", "notified", "deduplicated", "acknowledged", "resolved", "resolve_notified"]),
    );
    // Resolve notification replaces the page quietly.
    const resolvePush = state.pushes[1];
    expect(resolvePush.body.aps["interruption-level"]).toBe("passive");
    expect(resolvePush.body.aps.sound).toBeUndefined();
    expect(resolvePush.headers["apns-collapse-id"]).toBe(id);

    // Same dedup key after resolution opens a new incident.
    const c = await call("POST", "/v1/events", ev, { authorization: `Bearer ${key}` });
    expect(c.data.results[0].created).toBe(true);
    expect(c.data.results[0].alert_id).not.toBe(id);
  });

  it("lists alerts by status with search and pagination", async () => {
    for (let i = 0; i < 5; i++) await call("POST", "/v1/alerts", { title: `Alert ${i}`, service: i % 2 ? "web" : "db" });
    const all = await call("GET", "/v1/alerts?status=open&limit=3");
    expect(all.data.alerts).toHaveLength(3);
    expect(all.data.next_before).toBeTypeOf("number");
    const page2 = await call("GET", `/v1/alerts?status=open&limit=3&before=${all.data.next_before}`);
    expect(page2.data.alerts).toHaveLength(2);
    expect((await call("GET", "/v1/alerts?q=web")).data.alerts).toHaveLength(2);
    expect((await call("GET", "/v1/alerts?status=bogus")).status).toBe(400);
    const summary = (await call("GET", "/v1/summary")).data;
    expect(summary.triggered).toBe(5);
  });

  it("acknowledge-all and notes", async () => {
    await call("POST", "/v1/alerts", { title: "one" });
    const two = await call("POST", "/v1/alerts", { title: "two" });
    expect((await call("POST", "/v1/alerts/acknowledge-all")).data.acknowledged).toBe(2);
    const id = two.data.results[0].alert_id;
    await call("POST", `/v1/alerts/${id}/notes`, { message: "looking into it" });
    const ev = (await call("GET", `/v1/alerts/${id}`)).data.events;
    expect(ev.some((e: any) => e.type === "note" && e.message === "looking into it")).toBe(true);
  });
});

describe("escalation", () => {
  it("re-pages unacknowledged alerts until acknowledged", async () => {
    await registerDevice();
    await call("PATCH", "/v1/settings", { escalation: { repeat_interval_minutes: 5 } });
    const r = await call("POST", "/v1/alerts", { title: "Site down", severity: "high" });
    const id = r.data.results[0].alert_id;
    expect(state.pushes).toHaveLength(1);

    await runCron(); // too soon
    expect(state.pushes).toHaveLength(1);

    await ageAlert(id, 6);
    await runCron();
    expect(state.pushes).toHaveLength(2);
    expect(state.pushes[1].body.aps.alert.title).toContain("Site down");
    expect(state.pushes[1].body.kind).toBe("repeat");

    await call("POST", `/v1/alerts/${id}/acknowledge`);
    await ageAlert(id, 60);
    await runCron();
    expect(state.pushes).toHaveLength(2);
  });

  it("does not re-page severities outside the escalation policy, and honours max_repeats", async () => {
    await registerDevice();
    await call("PATCH", "/v1/settings", { escalation: { max_repeats: 1 } });
    const w = await call("POST", "/v1/alerts", { title: "disk 80%", severity: "warning" });
    const h = await call("POST", "/v1/alerts", { title: "disk 99%", severity: "high" });
    for (let i = 0; i < 3; i++) {
      await ageAlert(w.data.results[0].alert_id, 30);
      await ageAlert(h.data.results[0].alert_id, 30);
      await runCron();
    }
    const titles = state.pushes.map((p) => p.body.aps.alert.title);
    expect(titles.filter((t) => t.includes("disk 80%"))).toHaveLength(1);
    expect(titles.filter((t) => t.includes("disk 99%"))).toHaveLength(2); // first page + 1 repeat
  });

  it("snooze re-pages when it expires", async () => {
    await registerDevice();
    const r = await call("POST", "/v1/alerts", { title: "flaky" });
    const id = r.data.results[0].alert_id;
    const s = await call("POST", `/v1/alerts/${id}/snooze`, { minutes: 30 });
    expect(s.data.alert.status).toBe("acknowledged");
    expect(s.data.alert.snoozed_until).toBeGreaterThan(Date.now());
    await runCron();
    expect(state.pushes).toHaveLength(1);
    await env.DB.prepare("UPDATE alerts SET snoozed_until = ? WHERE id = ?").bind(Date.now() - 1000, id).run();
    await runCron();
    expect(state.pushes).toHaveLength(2);
    expect(state.pushes[1].body.kind).toBe("unsnooze");
    expect((await call("GET", `/v1/alerts/${id}`)).data.alert.status).toBe("triggered");
  });
});

describe("routing", () => {
  it("delivers low-severity alerts silently during quiet hours", async () => {
    await registerDevice();
    // A quiet window covering the whole day except one minute that's far away.
    const nowMin = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
    const fmt = (m: number) => `${String(Math.floor(((m + 1440) % 1440) / 60)).padStart(2, "0")}:${String((m + 1440) % 60).padStart(2, "0")}`;
    await call("PATCH", "/v1/settings", {
      quiet_hours: { enabled: true, start: fmt(nowMin - 60), end: fmt(nowMin + 60), timezone: "UTC", min_severity: "high" },
    });
    await call("POST", "/v1/alerts", { title: "warn", severity: "warning" });
    await call("POST", "/v1/alerts", { title: "crit", severity: "critical" });
    expect(state.pushes[0].body.aps["interruption-level"]).toBe("passive");
    expect(state.pushes[0].body.aps.sound).toBeUndefined();
    expect(state.pushes[0].headers["apns-priority"]).toBe("5");
    expect(state.pushes[1].body.aps["interruption-level"]).toBe("time-sensitive");
  });

  it("silences matching alerts during a maintenance window", async () => {
    await registerDevice();
    const s = await call("POST", "/v1/silences", { comment: "deploy", duration_minutes: 30, matcher: { service: "web" } });
    expect(s.status).toBe(201);
    await call("POST", "/v1/alerts", { title: "web 500s", service: "web" });
    await call("POST", "/v1/alerts", { title: "db slow", service: "db" });
    expect(state.pushes).toHaveLength(1);
    expect(state.pushes[0].body.aps.alert.title).toContain("db slow");
    const alerts = (await call("GET", "/v1/alerts")).data.alerts;
    expect(alerts.find((a: any) => a.title === "web 500s").silenced).toBe(true);
    // silenced alerts are never escalated
    for (const a of alerts) await ageAlert(a.id, 60);
    await runCron();
    expect(state.pushes.filter((p) => p.body.aps.alert.title.includes("web 500s"))).toHaveLength(0);
  });

  it("storm protection caps pushes per minute and retries later", async () => {
    await registerDevice();
    await call("PATCH", "/v1/settings", { max_pushes_per_minute: 2 });
    for (let i = 0; i < 4; i++) await call("POST", "/v1/alerts", { title: `storm ${i}` });
    expect(state.pushes).toHaveLength(2);
    await env.DB.prepare("UPDATE alert_events SET created_at = created_at - 120000").run();
    await runCron();
    expect(state.pushes).toHaveLength(4);
  });

  it("validates settings", async () => {
    expect((await call("PATCH", "/v1/settings", { quiet_hours: { timezone: "Mars/Olympus" } })).status).toBe(400);
    expect((await call("PATCH", "/v1/settings", { routing: { high: "loud" } })).status).toBe(400);
    expect((await call("PATCH", "/v1/settings", { quiet_hours: { start: "25:00" } })).status).toBe(400);
    const ok = await call("PATCH", "/v1/settings", { quiet_hours: { timezone: "America/New_York" }, unknown_key: 1 });
    expect(ok.status).toBe(200);
    expect(ok.data.settings.quiet_hours.timezone).toBe("America/New_York");
    expect(ok.data.settings.unknown_key).toBeUndefined();
  });
});

describe("integrations", () => {
  it("Cloudflare: test message, health check down then healthy", async () => {
    await registerDevice();
    const key = await createKey("cloudflare", { default_severity: "critical" });
    const h = { authorization: "", "cf-webhook-auth": key };
    const t = await call("POST", "/v1/integrations/cloudflare", { text: "Hello World! This is a test message" }, h);
    expect(t.status).toBe(202);
    const down = {
      name: "Origin health check",
      text: "api.example.com is Unhealthy",
      alert_type: "health_check_status_notification",
      policy_id: "pol1",
      data: { health_check_id: "hc1", status: "Unhealthy", zone_name: "example.com" },
      ts: 1700000000,
    };
    const r1 = await call("POST", "/v1/integrations/cloudflare", down, h);
    const id = r1.data.results[0].alert_id;
    let a = (await call("GET", `/v1/alerts/${id}`)).data.alert;
    expect(a.severity).toBe("critical");
    expect(a.dedup_key).toBe("cf:pol1:hc1");
    expect(a.service).toBe("example.com");
    await call("POST", "/v1/integrations/cloudflare", { ...down, data: { ...down.data, status: "Healthy" } }, h);
    a = (await call("GET", `/v1/alerts/${id}`)).data.alert;
    expect(a.status).toBe("resolved");
    expect((await call("POST", "/v1/integrations/cloudflare", down, { authorization: "", "cf-webhook-auth": "wrong" })).status).toBe(401);
  });

  it("Alertmanager / Grafana: firing then resolved", async () => {
    const key = await createKey();
    const payload = (status: string) => ({
      status,
      alerts: [
        {
          status,
          labels: { alertname: "HighLatency", severity: "warning", service: "checkout" },
          annotations: { summary: "p99 > 2s", description: "checkout is slow", runbook_url: "https://runbooks/x" },
          fingerprint: "abc123",
          generatorURL: "https://grafana/x",
        },
      ],
    });
    const r = await call("POST", `/v1/integrations/grafana?key=${key}`, payload("firing"), { authorization: "" });
    const id = r.data.results[0].alert_id;
    let a = (await call("GET", `/v1/alerts/${id}`)).data.alert;
    expect(a).toMatchObject({ title: "p99 > 2s", severity: "warning", service: "checkout", dedup_key: "am:abc123" });
    expect(a.links.map((l: any) => l.label)).toEqual(["Source", "Runbook"]);
    await call("POST", `/v1/integrations/alertmanager?key=${key}`, payload("resolved"), { authorization: "" });
    a = (await call("GET", `/v1/alerts/${id}`)).data.alert;
    expect(a.status).toBe("resolved");
  });

  it("PagerDuty Events v2 compatible endpoint", async () => {
    const key = await createKey();
    const ev = {
      routing_key: key,
      event_action: "trigger",
      dedup_key: "pd-1",
      payload: { summary: "Queue backlog", source: "worker-3", severity: "error", component: "queue" },
      links: [{ href: "https://example.com/q", text: "Queue" }],
    };
    const r = await call("POST", "/v2/enqueue", ev, { authorization: "" });
    expect(r.status).toBe(202);
    expect(r.data).toEqual({ status: "success", message: "Event processed", dedup_key: "pd-1" });
    const a = (await call("GET", "/v1/alerts")).data.alerts[0];
    expect(a).toMatchObject({ title: "Queue backlog", severity: "high", service: "queue" });
    await call("POST", "/v2/enqueue", { routing_key: key, event_action: "resolve", dedup_key: "pd-1" }, { authorization: "" });
    expect((await call("GET", "/v1/alerts?status=resolved")).data.alerts).toHaveLength(1);
  });

  it("integration keys are shown once and can be revoked", async () => {
    const r = await call("POST", "/v1/integration-keys", { name: "temp" });
    expect(r.data.secret).toMatch(/^opk_/);
    expect(r.data.endpoints.cloudflare).toBe("https://pager.test/v1/integrations/cloudflare");
    const list = (await call("GET", "/v1/integration-keys")).data.keys;
    expect(JSON.stringify(list)).not.toContain(r.data.secret);
    await call("DELETE", `/v1/integration-keys/${r.data.key.id}`);
    expect((await call("POST", "/v1/events", { title: "x" }, { authorization: `Bearer ${r.data.secret}` })).status).toBe(401);
  });
});

describe("monitors", () => {
  it("HTTP monitor alerts after N consecutive failures and auto-resolves", async () => {
    await registerDevice();
    let status = 500;
    state.external = (url) => (url.startsWith("https://site.test") ? new Response("hello", { status }) : new Response("", { status: 599 }));
    const m = (
      await call("POST", "/v1/monitors", {
        name: "Homepage",
        type: "http",
        config: { url: "https://site.test/", keyword: "hello" },
        failure_threshold: 2,
        severity: "critical",
        service: "web",
      })
    ).data.monitor;
    expect(m.interval_seconds).toBe(60);

    await runCron();
    expect(state.pushes).toHaveLength(0); // 1 failure, threshold 2
    await env.DB.prepare("UPDATE monitors SET next_check_at = 0").run();
    await runCron();
    expect(state.pushes).toHaveLength(1);
    expect(state.pushes[0].body.aps.alert.title).toBe("Homepage is failing");
    expect(state.pushes[0].body.aps.alert.body).toContain("HTTP 500");

    status = 200;
    await env.DB.prepare("UPDATE monitors SET next_check_at = 0").run();
    await runCron();
    const mon = (await call("GET", `/v1/monitors/${m.id}`)).data.monitor;
    expect(mon.state).toBe("ok");
    expect((await call("GET", "/v1/alerts?status=resolved")).data.alerts).toHaveLength(1);
  });

  it("HTTP monitor keyword check and run-now", async () => {
    state.external = () => new Response("maintenance page", { status: 200 });
    const m = (await call("POST", "/v1/monitors", { name: "kw", type: "http", config: { url: "https://site.test/", keyword: "OK" } })).data.monitor;
    const r = await call("POST", `/v1/monitors/${m.id}/run`);
    expect(r.data.result.ok).toBe(false);
    expect(r.data.result.message).toContain('missing "OK"');
  });

  it("heartbeat monitor: missed heartbeat pages, ping resolves, /fail pages", async () => {
    await registerDevice();
    const m = (await call("POST", "/v1/monitors", { name: "Nightly backup", type: "heartbeat", interval_seconds: 3600, config: { grace_seconds: 300 } }))
      .data.monitor;
    expect(m.heartbeat_url).toMatch(/^https:\/\/pager\.test\/v1\/heartbeat\/.+/);
    const path = new URL(m.heartbeat_url).pathname;

    await runCron();
    expect(state.pushes).toHaveLength(0);

    await env.DB.prepare("UPDATE monitors SET last_heartbeat_at = ? WHERE id = ?").bind(Date.now() - 2 * 3600_000, m.id).run();
    await runCron();
    expect(state.pushes).toHaveLength(1);
    expect(state.pushes[0].body.aps.alert.body).toContain("No heartbeat");

    const ping = await call("GET", path, undefined, { authorization: "" });
    expect(ping.data).toMatchObject({ ok: true, state: "ok" });
    expect((await call("GET", "/v1/alerts?status=resolved")).data.alerts).toHaveLength(1);

    const fail = await call("POST", `${path}/fail`, "exit code 3", { authorization: "" });
    expect(fail.data.state).toBe("failing");
    expect(state.pushes.at(-1)!.body.aps.alert.body).toContain("exit code 3");
    await runCron(); // must not auto-recover from an explicit failure
    expect((await call("GET", `/v1/monitors/${m.id}`)).data.monitor.state).toBe("failing");
    expect((await call("GET", "/v1/heartbeat/doesnotexist", undefined, { authorization: "" })).status).toBe(404);
  });

  it("Cloudflare Worker error-rate monitor queries GraphQL analytics", async () => {
    let gqlBody: any = null;
    state.external = (url, init) => {
      if (url === "https://cfapi.test/client/v4/graphql") {
        gqlBody = JSON.parse(init.bodyText!);
        return Response.json({
          data: { viewer: { accounts: [{ workersInvocationsAdaptive: [{ sum: { requests: 200, errors: 30, subrequests: 0 }, quantiles: { cpuTimeP50: 1, cpuTimeP99: 2500 } }] }] } },
          errors: null,
        });
      }
      return new Response("", { status: 599 });
    };
    const m = (
      await call("POST", "/v1/monitors", {
        name: "API errors",
        type: "cf_worker",
        config: { script_name: "api", metric: "error_rate", comparator: ">", threshold: 5, window_minutes: 10 },
      })
    ).data.monitor;
    const r = await call("POST", `/v1/monitors/${m.id}/run`);
    expect(gqlBody.variables).toMatchObject({ accountTag: "acct123", script: "api" });
    expect(r.data.result).toMatchObject({ ok: false, value: 15 });
    expect(r.data.result.message).toContain("15%");
  });

  it("Analytics Engine SQL monitor reads the value column", async () => {
    let sql = "";
    state.external = (url, init) => {
      if (url === "https://cfapi.test/client/v4/accounts/acct123/analytics_engine/sql") {
        sql = init.bodyText!;
        return Response.json({ meta: [{ name: "value", type: "UInt64" }], data: [{ value: "3" }], rows: 1 });
      }
      return new Response("", { status: 599 });
    };
    const m = (
      await call("POST", "/v1/monitors", {
        name: "Signups dropped",
        type: "cf_analytics_engine",
        config: { sql: "SELECT count() AS value FROM signups WHERE timestamp > NOW() - INTERVAL '1' HOUR", comparator: "<", threshold: 10 },
      })
    ).data.monitor;
    const r = await call("POST", `/v1/monitors/${m.id}/run`);
    expect(sql).toContain("FROM signups");
    expect(r.data.result).toMatchObject({ ok: false, value: 3 });
  });

  it("validates monitor config", async () => {
    expect((await call("POST", "/v1/monitors", { name: "x", type: "http", config: { url: "ftp://x" } })).status).toBe(400);
    expect((await call("POST", "/v1/monitors", { name: "x", type: "nope" })).status).toBe(400);
    expect((await call("POST", "/v1/monitors", { name: "x", type: "cf_worker", config: { script_name: "a", threshold: "abc" } })).status).toBe(400);
  });

  it("disabling or deleting a monitor resolves its alert", async () => {
    state.external = () => new Response("", { status: 500 });
    const m = (await call("POST", "/v1/monitors", { name: "x", type: "http", failure_threshold: 1, config: { url: "https://site.test" } })).data.monitor;
    await runCron();
    expect((await call("GET", "/v1/alerts")).data.alerts).toHaveLength(1);
    await call("PATCH", `/v1/monitors/${m.id}`, { enabled: false });
    expect((await call("GET", "/v1/alerts")).data.alerts).toHaveLength(0);
    expect((await call("GET", `/v1/monitors/${m.id}`)).data.monitor.state).toBe("unknown");
  });
});

it("admin token constant is long enough for the server check", () => {
  expect(ADMIN.length).toBeGreaterThanOrEqual(16);
});

it("entry module only exports the handler (workerd rejects other named exports)", async () => {
  const mod = await import("../src/index");
  expect(Object.keys(mod)).toEqual(["default"]);
});
