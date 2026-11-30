import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { b64encode, open } from "../../shared/crypto";
import { TOKEN_A, TOKEN_B, call, resetAll, state } from "./helpers";

beforeEach(resetAll);

const pushKey = () => b64encode(crypto.getRandomValues(new Uint8Array(32)));

describe("end-to-end encrypted push content", () => {
  it("seals title/subtitle/body per device; plaintext devices are unchanged", async () => {
    const key = pushKey();
    await call("POST", "/v1/devices", { token: TOKEN_A, name: "enc", push_key: key });
    await call("POST", "/v1/devices", { token: TOKEN_B, name: "plain" });
    await call("POST", "/v1/alerts", { title: "Payments DB down", body: "conn refused", severity: "critical", service: "payments" });

    const enc = state.pushes.find((p) => p.token === TOKEN_A)!;
    const plain = state.pushes.find((p) => p.token === TOKEN_B)!;

    // Nothing sensitive in the clear.
    const clear = JSON.stringify(enc.body);
    expect(clear).not.toContain("Payments");
    expect(clear).not.toContain("conn refused");
    expect(clear).not.toContain("payments");
    expect(enc.body.aps.alert).toEqual({ title: "OpenPager", body: "New critical alert" });
    expect(enc.body.aps["mutable-content"]).toBe(1);
    expect(enc.body.aps["thread-id"]).toBeUndefined();
    // Loudness and actions still work without decryption.
    expect(enc.body.aps["interruption-level"]).toBe("time-sensitive");
    expect(enc.body.aps.category).toBe("OPENPAGER_ALERT");
    expect(enc.body.alert_id).toBe(plain.body.alert_id);

    const secret = JSON.parse(await open(key, enc.body.e));
    expect(secret).toEqual({
      title: "Payments DB down",
      subtitle: "🔴 CRITICAL · payments",
      body: "conn refused",
      thread_id: "payments",
    });
    expect(plain.body.aps.alert.title).toBe("Payments DB down");
    expect(plain.body.e).toBeUndefined();
  });

  it("never returns push keys or tokens from the API and rejects bad keys", async () => {
    const r = await call("POST", "/v1/devices", { token: TOKEN_A, push_key: pushKey() });
    expect(r.data.device.encrypted).toBe(true);
    expect(r.data.device.push_key).toBeUndefined();
    expect(r.data.device.token).toBeUndefined();
    const list = await call("GET", "/v1/devices");
    expect(JSON.stringify(list.data)).not.toMatch(/push_key|"token"/);
    expect((await call("POST", "/v1/devices", { token: TOKEN_B, push_key: "short" })).status).toBe(400);
  });
});

describe("relay mode", () => {
  const RELAY = { PUSH_MODE: "relay", RELAY_URL: "https://relay.test/", APNS_KEY_ID: undefined };

  function mockRelay() {
    const seen = { registrations: 0, pushes: [] as any[], auth: [] as string[] };
    let validId = "inst1";
    state.external = (url, init) => {
      if (url === "https://relay.test/v1/installations") {
        seen.registrations++;
        validId = `inst${seen.registrations}`;
        return Response.json({ id: validId, secret: "s3cret" }, { status: 201 });
      }
      if (url === "https://relay.test/v1/push") {
        const auth = init.headers!["authorization" as keyof HeadersInit] as unknown as string;
        seen.auth.push(auth);
        if (auth !== `Bearer ${validId}.s3cret`) return Response.json({ error: "Unauthorized" }, { status: 401 });
        const body = JSON.parse(init.bodyText!);
        seen.pushes.push(body);
        if (body.token === TOKEN_B) return Response.json({ ok: false, status: 410, reason: "Unregistered", invalid_token: true });
        return Response.json({ ok: true, status: 200 });
      }
      return new Response("", { status: 599 });
    };
    return {
      seen,
      revoke: () => (validId = "revoked"),
    };
  }

  it("registers once, forwards sealed pushes, and never talks to APNs directly", async () => {
    const relay = mockRelay();
    const key = pushKey();
    await call("POST", "/v1/devices", { token: TOKEN_A, push_key: key }, {}, RELAY);
    const cfg = (await call("GET", "/v1/config", undefined, {}, RELAY)).data;
    expect(cfg).toMatchObject({ push_mode: "relay", push_configured: true, relay_url: "https://relay.test/", apns_bundle_id: null });

    await call("POST", "/v1/alerts", { title: "secret title", severity: "high" }, {}, RELAY);
    await call("POST", "/v1/alerts", { title: "another", severity: "high" }, {}, RELAY);

    expect(state.pushes).toHaveLength(0); // no direct APNs traffic
    expect(relay.seen.registrations).toBe(1);
    expect(relay.seen.pushes).toHaveLength(2);
    const p = relay.seen.pushes[0];
    expect(p).toMatchObject({ token: TOKEN_A, environment: "production", priority: 10 });
    expect(JSON.stringify(p)).not.toContain("secret title");
    expect(JSON.parse(await open(key, p.payload.e)).title).toBe("secret title");
  });

  it("re-registers if the relay revokes the installation, and disables dead tokens", async () => {
    const relay = mockRelay();
    await call("POST", "/v1/devices", { token: TOKEN_A, push_key: pushKey() }, {}, RELAY);
    await call("POST", "/v1/devices", { token: TOKEN_B, push_key: pushKey() }, {}, RELAY);
    await call("POST", "/v1/alerts", { title: "one" }, {}, RELAY);
    relay.revoke();
    await call("POST", "/v1/alerts", { title: "two" }, {}, RELAY);
    expect(relay.seen.registrations).toBe(2);
    const devices = (await call("GET", "/v1/devices", undefined, {}, RELAY)).data.devices;
    expect(devices.find((d: any) => d.token_suffix === TOKEN_B.slice(-8)).enabled).toBe(false);
    expect(devices.find((d: any) => d.token_suffix === TOKEN_A.slice(-8)).enabled).toBe(true);
    const alerts = (await call("GET", "/v1/alerts", undefined, {}, RELAY)).data.alerts;
    const first = alerts.find((a: any) => a.title === "one");
    const detail = (await call("GET", `/v1/alerts/${first.id}`, undefined, {}, RELAY)).data;
    expect(detail.events.find((e: any) => e.type === "notified").message).toContain("Delivered to 1/2");
    expect(detail.events.find((e: any) => e.type === "notified").message).toContain("Unregistered");
  });

  it("reports a clear error when nothing is configured", async () => {
    await call("POST", "/v1/devices", { token: TOKEN_A }, {}, { APNS_KEY_ID: undefined, RELAY_URL: undefined, PUSH_MODE: undefined });
    const r = await call("POST", "/v1/test", {}, {}, { APNS_KEY_ID: undefined, RELAY_URL: undefined });
    expect(r.data.events.find((e: any) => e.type === "notified").message).toContain("Push not configured");
    expect((await call("GET", "/v1/config", undefined, {}, { APNS_KEY_ID: undefined })).data.push_mode).toBe("none");
    expect(env.DB).toBeDefined();
  });
});
