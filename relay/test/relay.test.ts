import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import relay from "../src/index";

const TOKEN = "d".repeat(64);
let apns: { token: string; headers: Record<string, string>; body: any }[] = [];
let apnsStatus: { status: number; reason?: string } | null = null;

beforeEach(async () => {
  apns = [];
  apnsStatus = null;
  await env.DB.prepare("DELETE FROM installations").run();
  vi.restoreAllMocks();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (url.host !== "apns.test") return new Response("unexpected", { status: 599 });
    apns.push({ token: url.pathname.split("/").pop()!, headers: Object.fromEntries(req.headers), body: await req.json() });
    if (apnsStatus) return new Response(JSON.stringify({ reason: apnsStatus.reason }), { status: apnsStatus.status });
    return new Response(null, { status: 200 });
  });
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, envOverride: Partial<typeof env> = {}) {
  const res = await relay.fetch(
    new Request(`https://relay.test${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { ...env, ...envOverride } as typeof env,
  );
  return { status: res.status, data: (await res.json()) as any };
}

async function register() {
  // The real per-IP limiter (5/min) would trip across tests; it's exercised explicitly below.
  const r = await call("POST", "/v1/installations", {}, {}, { REGISTER_LIMITER: undefined });
  expect(r.status).toBe(201);
  return `Bearer ${r.data.id}.${r.data.secret}`;
}

const payload = (extra: Record<string, unknown> = {}) => ({
  aps: {
    alert: { title: "OpenPager", body: "New critical alert" },
    "interruption-level": "time-sensitive",
    sound: "pager.wav",
    category: "OPENPAGER_ALERT",
    badge: 1,
    "mutable-content": 1,
  },
  e: "AAAA",
  alert_id: "abc",
  kind: "trigger",
  ...extra,
});

describe("relay", () => {
  it("health reports configuration", async () => {
    expect((await call("GET", "/health")).data).toMatchObject({ ok: true, bundle_id: "dev.openpager.official", registration_open: true });
  });

  it("forwards authenticated pushes to APNs with the relay's own key and topic", async () => {
    const auth = await register();
    const r = await call(
      "POST",
      "/v1/push",
      { token: TOKEN, environment: "sandbox", payload: payload(), priority: 10, collapse_id: "abc" },
      { authorization: auth },
    );
    expect(r.data).toEqual({ ok: true, status: 200, reason: null, invalid_token: false });
    expect(apns).toHaveLength(1);
    expect(apns[0].token).toBe(TOKEN);
    expect(apns[0].headers["apns-topic"]).toBe("dev.openpager.official");
    expect(apns[0].headers["apns-collapse-id"]).toBe("abc");
    expect(apns[0].headers.authorization).toMatch(/^bearer ey/);
    expect(apns[0].body).toEqual(payload());
    const row = await env.DB.prepare("SELECT push_count FROM installations").first<{ push_count: number }>();
    expect(row?.push_count).toBe(1);
  });

  it("passes APNs failures back, flagging dead tokens", async () => {
    const auth = await register();
    apnsStatus = { status: 410, reason: "Unregistered" };
    const r = await call("POST", "/v1/push", { token: TOKEN, payload: payload() }, { authorization: auth });
    expect(r.data).toEqual({ ok: false, status: 410, reason: "Unregistered", invalid_token: true });
  });

  it("rejects unauthenticated, wrong-secret and disabled installations", async () => {
    const auth = await register();
    expect((await call("POST", "/v1/push", { token: TOKEN, payload: payload() })).status).toBe(401);
    expect((await call("POST", "/v1/push", { token: TOKEN, payload: payload() }, { authorization: auth + "x" })).status).toBe(401);
    await env.DB.prepare("UPDATE installations SET disabled = 1").run();
    expect((await call("POST", "/v1/push", { token: TOKEN, payload: payload() }, { authorization: auth })).status).toBe(403);
    expect(apns).toHaveLength(0);
  });

  it("only forwards well-formed OpenPager notifications", async () => {
    const auth = await register();
    const bad = [
      payload({ evil: 1 }),
      { ...payload(), aps: { ...payload().aps, "content-available": 1 } },
      { ...payload(), aps: { ...payload().aps, category: "SOMETHING_ELSE" } },
      { ...payload(), aps: { ...payload().aps, "interruption-level": "loud" } },
      { ...payload(), aps: { ...payload().aps, alert: { title: "x", launchImage: "y" } } },
      payload({ e: "not base64!" }),
      payload({ e: "A".repeat(5000) }),
    ];
    for (const p of bad) {
      const r = await call("POST", "/v1/push", { token: TOKEN, payload: p }, { authorization: auth });
      expect([400, 413]).toContain(r.status);
    }
    expect((await call("POST", "/v1/push", { token: "zz", payload: payload() }, { authorization: auth })).status).toBe(400);
    expect(apns).toHaveLength(0);
  });

  it("caps expiry at 24 hours", async () => {
    const auth = await register();
    await call("POST", "/v1/push", { token: TOKEN, payload: payload(), expiration: 9_999_999_999 }, { authorization: auth });
    expect(Number(apns[0].headers["apns-expiration"])).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 86400);
  });

  it("can close registration", async () => {
    const r = await call("POST", "/v1/installations", {}, {}, { ALLOW_REGISTRATION: "false" });
    expect(r.status).toBe(403);
  });

  it("applies rate limits", async () => {
    const auth = await register();
    const deny = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    expect((await call("POST", "/v1/push", { token: TOKEN, payload: payload() }, { authorization: auth }, { TOKEN_LIMITER: deny })).status).toBe(429);
    expect((await call("POST", "/v1/installations", {}, {}, { REGISTER_LIMITER: deny })).status).toBe(429);
    // The configured limiter (5/min per IP) really enforces in the runtime.
    const statuses = [];
    for (let i = 0; i < 7; i++) statuses.push((await call("POST", "/v1/installations", {}, { "cf-connecting-ip": "203.0.113.9" })).status);
    expect(statuses).toContain(429);
  });

  it("entry module only exports the handler", async () => {
    expect(Object.keys(await import("../src/index"))).toEqual(["default"]);
  });
});
