import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import worker from "../src/index";

export const ADMIN = "test-admin-token-0123456789";
export const BASE = "https://pager.test";

export interface Push {
  token: string;
  headers: Record<string, string>;
  body: any;
}

export const state = {
  pushes: [] as Push[],
  /** Status/reason APNs should answer with, per device token. */
  apnsResponses: new Map<string, { status: number; reason?: string }>(),
  /** Handler for any non-APNs outbound fetch (monitors, Cloudflare API). */
  external: (_url: string, _init: RequestInit & { bodyText?: string }): Response | Promise<Response> =>
    new Response("not mocked", { status: 599 }),
};

export async function resetAll() {
  state.pushes = [];
  state.apnsResponses.clear();
  state.external = () => new Response("not mocked", { status: 599 });
  for (const t of ["alert_events", "alerts", "devices", "monitors", "silences", "integration_keys", "settings"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  vi.restoreAllMocks();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const bodyText = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
    if (url.host === "apns.test") {
      const token = url.pathname.split("/").pop()!;
      state.pushes.push({ token, headers: Object.fromEntries(req.headers), body: JSON.parse(bodyText) });
      const r = state.apnsResponses.get(token);
      if (r) return new Response(JSON.stringify({ reason: r.reason }), { status: r.status });
      return new Response(null, { status: 200 });
    }
    return state.external(req.url, { method: req.method, headers: Object.fromEntries(req.headers), bodyText });
  });
}

export async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, envOverride?: Record<string, unknown>) {
  const h: Record<string, string> = { authorization: `Bearer ${ADMIN}`, ...headers };
  if (h.authorization === "") delete h.authorization;
  const init: RequestInit = { method, headers: h };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    (init.headers as Record<string, string>)["content-type"] = "application/json";
  }
  const res = await worker.fetch(new Request(`${BASE}${path}`, init), (envOverride ? { ...env, ...envOverride } : env) as typeof env);
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

export async function runCron() {
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController({ cron: "* * * * *", scheduledTime: Date.now() }), env, ctx);
  await waitOnExecutionContext(ctx);
}

export const TOKEN_A = "a".repeat(64);
export const TOKEN_B = "b".repeat(64);

export async function registerDevice(token = TOKEN_A, environment = "production") {
  const r = await call("POST", "/v1/devices", { token, name: "Test iPhone", environment });
  if (r.status !== 200) throw new Error(`register failed: ${JSON.stringify(r.data)}`);
  return r.data.device;
}

export async function createKey(name = "ci", extra: Record<string, unknown> = {}) {
  const r = await call("POST", "/v1/integration-keys", { name, ...extra });
  return r.data.secret as string;
}

/** Make an alert look like it was last paged `minutes` ago. */
export async function ageAlert(id: string, minutes: number) {
  await env.DB.prepare("UPDATE alerts SET last_notified_at = ? WHERE id = ?")
    .bind(Date.now() - minutes * 60_000, id)
    .run();
}
