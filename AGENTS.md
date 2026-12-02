# Agent guide: deploying OpenPager

This repo is a template. Deploy it for a user by filling one config file and running one script per component.
**Never commit deployment-specific values** (team ID, bundle ID, D1 IDs, account ID, relay URL, keys, tokens). The `hygiene` CI workflow enforces this.

Agents usually get one of two jobs:

- **Integrate an app with an existing OpenPager server** (most common): see [Integrate an app](#integrate-an-app) below.
- **Deploy OpenPager for a user**: see sections 1–3.

## Integrate an app

Goal: the user's app pages them when something important breaks, and resolves the page when it recovers.

1. **Get the two values.**
   - `OPENPAGER_URL` is the server URL.
   - `OPENPAGER_KEY` is an integration key, `opk_…`. Ask the user for one. If they give you the admin `API_TOKEN` instead, create a key yourself:
     ```bash
     curl -s -X POST "$OPENPAGER_URL/v1/integration-keys" -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" -d '{"name":"<app name>","default_severity":"high"}'
     ```
     The key is the `secret` field in the response, and it's shown only once. Never use `API_TOKEN` itself inside the app.
2. **Store both as secrets or env vars.** Use the project's existing mechanism: `wrangler secret put`, `.env` plus a secrets manager, CI secrets, and so on. Never commit them.
3. **Add one small helper,** `page(...)`. The README Quickstart has TypeScript and Python versions; port it to the project's language. The requirements:
   - It sends `POST $OPENPAGER_URL/v1/events` with `Authorization: Bearer $OPENPAGER_KEY` and a JSON body. The server answers `202`.
   - It's fire-and-forget with a ~5 s timeout. A paging failure must never throw into, block or slow the app. In Cloudflare Workers, use `ctx.waitUntil`.
4. **Call it at the places that indicate a real incident.** Ask the user what should wake them if it isn't obvious. Pass:
   - `dedup_key`: stable per failure type, such as `db-unreachable` or `stripe-webhook-failures`. Repeats while the alert is open don't page again.
   - `severity`: `critical` means wake me now (outage, data loss). `high` means act soon, `warning` means look today, and `info` arrives silently.
   - `title`: short, what's wrong.
   - `body`: the detail.
   - `service`: the component.
   - `links`, optionally: `[{"label","url"}]`, for a dashboard or runbook.
5. **Resolve on recovery** when the code can detect it: send `{"action":"resolve","dedup_key":"…"}`. Don't page per request or per error. Page on a condition (a threshold, or N consecutive failures) and resolve when it clears.
6. **Use the built-in monitors for things the server can check itself.** Don't hand-roll pings for these; create monitors in the iOS app or with `POST /v1/monitors` (see README "Monitors"):
   - **Scheduled jobs:** create a `heartbeat` monitor and add `curl -fsS -m 10 --retry 3 <heartbeat_url>` at the end of the job. Use `<heartbeat_url>/fail` on error.
   - **Uptime:** an `http` monitor.
   - **Cloudflare Worker error rates:** a `cf_worker` monitor.
7. **Verify** by sending one test event, telling the user to expect it, then resolving it:
   ```bash
   curl -s -X POST "$OPENPAGER_URL/v1/events" -H "Authorization: Bearer $OPENPAGER_KEY" -H "Content-Type: application/json" -d '{"title":"Integration test from <app>","severity":"info","dedup_key":"integration-test"}'
   curl -s -X POST "$OPENPAGER_URL/v1/events" -H "Authorization: Bearer $OPENPAGER_KEY" -H "Content-Type: application/json" -d '{"action":"resolve","dedup_key":"integration-test"}'
   ```
   Expect `{"ok":true,...}` back. A `401` means the key is wrong or revoked.

Other formats are also accepted, if the project already emits them:
- **Grafana / Alertmanager webhooks:** `/v1/integrations/grafana?key=opk_…`
- **PagerDuty Events v2:** `/v2/enqueue`, with the key as `routing_key`
- **Cloudflare Notifications webhooks:** `/v1/integrations/cloudflare`, with the key as the webhook secret

The full API is in `docs/api.md`.

## 1. Find out which setup the user wants

| The user… | `server.push_mode` | Deploy | Ask them for |
|---|---|---|---|
| Installs the published OpenPager app | `relay` (default; `server.relay_url` defaults to the official relay) | `worker/` | Cloudflare access only |
| Builds the iOS app themselves | `direct` | `worker/`, then the app on a Mac | Cloudflare access, Apple Team ID, bundle ID, APNs Key ID and `.p8` file |
| Publishes an app build for others | n/a | `relay/` (plus `worker/` if they use it themselves) | Same as direct mode |

**Cloudflare access:** `npx wrangler login` on the user's machine, or a `CLOUDFLARE_API_TOKEN` with Workers Scripts:Edit and D1:Edit permissions.

**Optional metric monitors:** a Cloudflare account ID, plus `OPENPAGER_CF_API_TOKEN` (Account Analytics:Read).

## 2. Configure and deploy

```bash
cp openpager.config.example.json openpager.config.json
```

Fill in the config. If the user has a `.p8` file, put it in the repo root (`*.p8` is gitignored). Then validate:

```bash
node scripts/configure.mjs --check
```

That prints a list of anything missing or still set to an example value, and exits 1 if there is any.

Deploy the server:

```bash
cd worker && npm ci && npm test && npm run setup
```

If the user publishes an app build, deploy the relay too:

```bash
cd relay && npm ci && npm test && npm run setup
```

How setup behaves:
- **Both setups are non-interactive and idempotent.** They find or create the D1 database and write its id back into `openpager.config.json`, generate the gitignored `wrangler.local.jsonc`, migrate, deploy, and only set secrets that are missing.
- **The worker setup prints `API_TOKEN` once.** Give it to the user for the iOS app. Don't write it to any file.
- **Env vars can replace the config file.** Every value can be passed as an env var instead: `OPENPAGER_PUSH_MODE`, `OPENPAGER_RELAY_URL`, `OPENPAGER_TEAM_ID`, `OPENPAGER_BUNDLE_ID`, `OPENPAGER_APNS_KEY_ID`, `OPENPAGER_APNS_KEY_PATH`, `OPENPAGER_WORKER_NAME`, `OPENPAGER_D1_NAME`, `OPENPAGER_D1_ID`, `OPENPAGER_CF_ACCOUNT_ID`, `OPENPAGER_RELAY_WORKER_NAME`, `OPENPAGER_RELAY_D1_NAME`, `OPENPAGER_RELAY_D1_ID`, `OPENPAGER_DOMAIN`, `OPENPAGER_RELAY_DOMAIN`. Env vars win over the file.
- **Later deploys:** after `git pull`, re-run `npm run setup` in that folder. It applies new migrations; `npm run deploy` doesn't.

## 3. Verify

Server health and a test page:

```bash
curl -s https://<worker>/health
curl -s -X POST https://<worker>/v1/test -H "Authorization: Bearer $API_TOKEN"
```

The first should return `{"ok":true}`. The second sends a test page. Its JSON response includes the alert's timeline: look for a `notified` event saying "Delivered to N/N device(s)". If it says "No devices registered", the user hasn't connected the app yet.

Relay health:

```bash
curl -s https://<relay>/health
```

It should return `{"ok":true,...}`.

## iOS (direct mode / publishers)

The iOS build needs a Mac or Xcode Cloud; see README "Build the app yourself".
- **Two App IDs:** the bundle ID and `<bundle id>.NotificationService`.
- **Xcode Cloud** needs the workflow env vars `OPENPAGER_TEAM_ID` and `OPENPAGER_BUNDLE_ID`.
- **Never** set a team in Xcode's Signing UI.

## Development

Run `npm test` in `worker/` or `relay/`. Both suites run in the Workers runtime. Code shared by the two Workers is in `shared/`. The HTTP API is documented in `docs/api.md`, and the relay protocol and trust model in `docs/relay.md`.
