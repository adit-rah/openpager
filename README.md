# OpenPager

A self-hostable pager service. You deploy it on your own Cloudflare account, point your alerts at it, and it pages your iPhone.

- **Alert sources:** Cloudflare Notifications, your own code (one `fetch`), Grafana/Alertmanager, anything that speaks the PagerDuty Events v2 format, and built-in monitors (HTTP checks, cron heartbeats, Cloudflare Worker/zone metrics, Analytics Engine SQL).
- **Pages are loud:** time-sensitive iOS notifications that break through Focus, plus critical alerts where the app has Apple's entitlement.
- **You deal with them from the lock screen:** acknowledge, snooze or resolve. Un-acked pages repeat until you do.
- **Use the published app, or build your own from this repo.** Either way, alert content is **end-to-end encrypted** to your phone.

```
 Cloudflare Notifications ─┐                     YOUR infrastructure
 Your apps / scripts ──────┤  POST          ┌───────────────────────────────┐
 Grafana / Alertmanager ───┼──────────────▶ │  OpenPager server (Worker+D1) │
 PagerDuty-style senders ──┤                │  dedup · escalation · monitors │
 Cron heartbeats ──────────┘                └──────────────┬────────────────┘
                                         sealed per device │ (AES-256-GCM)
                       ┌─── relay mode ────────────────────┴──── direct mode ───┐
                       ▼                                                        ▼
        ┌──────────────────────────────┐                                        │
        │ OpenPager Relay (app owner's)│  sees only ciphertext                  │
        └──────────────┬───────────────┘                                        │
                       ▼                                                        ▼
                     APNs ──────────────────────▶ iPhone app ◀── decrypts on device
```

## Three ways to run it

| You… | Push mode | You deploy | You need |
|---|---|---|---|
| **Use the published OpenPager app** (App Store / TestFlight) | `relay` (default; nothing to configure) | the server | A Cloudflare account. No Apple account. |
| **Build the app yourself** from this repo (a fork, or a private build) | `direct` | the server + your app build | Cloudflare plus an Apple Developer account |
| **Publish an app build for others** (like the official app) | n/a | a relay + your app build (and a server if you use it yourself) | Cloudflare plus an Apple Developer account |

**Why a relay?** Apple only accepts pushes for an app when they're signed with *that app's* key. Your self-hosted server can't hold the published app's key, so it hands the page to the app publisher's relay, which signs it and forwards it to Apple. Before anything leaves your server, the title, body and service name are encrypted with a key that only your phone has. The relay and Apple see only generic text ("New critical alert"), the loudness level and an opaque ID. Details are in [docs/relay.md](docs/relay.md).

> **Why a server and not an app that runs in the background?** iOS doesn't let apps run persistent background processes. Push notifications are the only reliable way to wake a phone.

## Features

| | |
|---|---|
| **Alert lifecycle** | triggered → acknowledged → resolved. Dedup keys group repeats into one incident and count occurrences. Each alert has a timeline of every page, ack and note. |
| **Escalation** | Re-pages un-acked alerts every *N* minutes (default 5, up to 12 times, or forever). You choose which severities escalate. |
| **Lock-screen actions** | Acknowledge · Snooze 30 min · Snooze 2 h · Resolve (Resolve needs Face ID). |
| **Severity routing** | critical / high / warning / info each map to an iOS interruption level: critical, time-sensitive, normal or silent. |
| **Quiet hours, maintenance windows** | Below a chosen severity, alerts arrive silently overnight. Silence by service, source or title for a set period. |
| **Auto-resolve** | Monitors and Cloudflare health checks resolve their own alerts when they recover. A quiet "✅ Resolved" notification replaces the page. |
| **Storm protection** | Caps pushes per minute. Pages that were held back are retried later. |
| **Monitors** | HTTP (status, keyword, latency), heartbeats (dead-man's switch for cron jobs), Cloudflare Worker error rate/CPU, zone 4xx/5xx rate, Analytics Engine SQL, custom GraphQL Analytics queries. |
| **Integrations** | Cloudflare webhook (`cf-webhook-auth`), native JSON, Grafana/Alertmanager, PagerDuty Events v2. Each sender gets its own integration key, which you can revoke. |
| **E2E encryption** | Per-device AES-256-GCM key, generated on the phone. Decrypted by a Notification Service Extension. |

## Setup

**Everything is driven by one gitignored file, `openpager.config.json`.**
- `scripts/configure.mjs` generates the deployment files from it: `worker/wrangler.local.jsonc`, `relay/wrangler.local.jsonc` and `ios/Config/Local.xcconfig`, all gitignored.
- Every value can also come from an `OPENPAGER_*` environment variable.
- Setup is non-interactive and safe to re-run, so a coding agent can do it for you; see [AGENTS.md](AGENTS.md).
- Tracked files only ever contain placeholders, and the `hygiene` CI check enforces it.

```bash
cp openpager.config.example.json openpager.config.json
```

| Field | Env var | Needed for |
|---|---|---|
| `server.push_mode` | `OPENPAGER_PUSH_MODE` | Server. `relay` (default) or `direct`. |
| `server.relay_url` | `OPENPAGER_RELAY_URL` | Server, relay mode. Defaults to the official app's relay, `https://openpager-relay.alders.dev`. |
| `server.custom_domain`, `relay.custom_domain` | `OPENPAGER_DOMAIN`, `OPENPAGER_RELAY_DOMAIN` | Optional, e.g. `pager.example.com`. The zone must be on your Cloudflare account; Cloudflare creates the DNS record and certificate. |
| `server.worker_name`, `server.d1_database_name` | `OPENPAGER_WORKER_NAME`, `OPENPAGER_D1_NAME` | Optional. Default `openpager`. |
| `server.d1_database_id` | `OPENPAGER_D1_ID` | Leave empty; setup fills it in. |
| `server.cloudflare_account_id` | `OPENPAGER_CF_ACCOUNT_ID` | Optional. Only needed for metric monitors. |
| `apple.team_id`, `apple.bundle_id` | `OPENPAGER_TEAM_ID`, `OPENPAGER_BUNDLE_ID` | Building the app; direct mode; relay |
| `apple.apns_key_id`, `apple.apns_key_path` | `OPENPAGER_APNS_KEY_ID`, `OPENPAGER_APNS_KEY_PATH` | Direct mode; relay. Put the `.p8` in the repo root (`*.p8` is gitignored). |
| `relay.*` | `OPENPAGER_RELAY_*` | Only if you publish an app build |

### Deploy the server

```bash
cd worker
npm ci
npx wrangler login
npm run setup
```

Instead of `wrangler login`, you can set `CLOUDFLARE_API_TOKEN` in the environment.

`npm run setup`:
- validates the config
- finds or creates the D1 database and saves its id back to your config
- generates `wrangler.local.jsonc`
- migrates and deploys
- sets missing secrets: `API_TOKEN` (generated and printed once, for the app), plus the APNs key in direct mode

Optional flags:
- **Metric monitors:** set `OPENPAGER_CF_API_TOKEN` (a token with **Account Analytics: Read**) before running setup.
- **`--rotate-api-token`** replaces the app's token.
- **`--update-secrets`** re-uploads the APNs key.

Later deploys are `npm run deploy`.

Then open the app, enter your Worker URL and the `API_TOKEN`, allow notifications, and use **Settings → Send test page**.

### Build the app yourself (direct mode)

1. **Register an App ID** for your bundle ID at [developer.apple.com](https://developer.apple.com/account/resources/identifiers/list), with **Push Notifications** and **Time Sensitive Notifications** enabled. Register a second one for `<bundle id>.NotificationService`; it needs no capabilities.
2. **Create an APNs key** (Keys → **+** → *Apple Push Notifications service*). Download the `.p8` and note its Key ID.
3. **Fill in the config.** Set `server.push_mode` to `"direct"` and fill in the `apple` section. Run `npm run setup` in `worker/`; it also writes `ios/Config/Local.xcconfig`.
4. **Generate and open the project:**
   ```bash
   cd ios && brew install xcodegen && xcodegen && open OpenPager.xcodeproj
   ```
   Run it on your iPhone; push doesn't work in the Simulator.

Set the signing team **only** through the config. If you pick a team in Xcode's Signing UI, Xcode writes it into the project file, and CI will flag it.

- **Builds installed from Xcode** register as the APNs *sandbox* environment. **TestFlight and App Store builds** register as *production*. The app detects which one it is and tells the server.
- **Make pages break through Focus:** iOS Settings → Focus → (each mode) → Apps → add OpenPager, or turn on *Time Sensitive Notifications*.

### Publish an app build (relay)

If other people's servers will push to your build, deploy a relay with the same `apple` config:

```bash
cd relay
npm ci
npm run setup
```

Publish the relay's URL alongside the app; self-hosters put it in `server.relay_url`. The relay is small, stores no alert content, rate-limits per server and per device, and lets you close registration or disable a server. See [docs/relay.md](docs/relay.md).

#### Xcode Cloud → TestFlight / App Store

`ios/ci_scripts/ci_post_clone.sh` writes `Local.xcconfig` from workflow environment variables, then regenerates the project. The repo only ever holds placeholders.

1. **Prepare App Store Connect and the repo.**
   - Create the app in App Store Connect.
   - Make sure both App IDs (the app and `.NotificationService`) exist.
   - Commit the generated `ios/OpenPager.xcodeproj`; it contains no personal values.
2. **Create the workflow.** In Xcode: **Integrate → Create Workflow…**. Pick the *OpenPager* product, grant access to the repo, and link the App Store Connect app.
3. **Edit the workflow:**
   - **Environment variables:** add `OPENPAGER_TEAM_ID` and `OPENPAGER_BUNDLE_ID`.
   - **Start condition:** changes on `main` in `ios/`.
   - **Action:** Archive (iOS), with deployment preparation set to TestFlight or App Store.
   - **Post-action:** TestFlight Internal Testing.

### Send Cloudflare alerts to it

1. **Create a key in the app.** **Settings → Integrations & keys → +**. Name it "Cloudflare", pick a default severity, and copy the key.
2. **Add a Cloudflare webhook.** In the Cloudflare dashboard, go to **Notifications → Destinations → Webhooks → Create**.
   - **URL:** `https://<your-worker>/v1/integrations/cloudflare`
   - **Secret:** the key you copied. Cloudflare sends it in the `cf-webhook-auth` header.
3. **Attach the webhook** to any notification: health checks, Workers alerts, DDoS, origin errors, SSL, usage-based billing, and so on.

To override severity or service for a single webhook, append `?severity=critical&service=api` to the URL.

## Sending alerts from your own code

```bash
curl -X POST https://<your-worker>/v1/events \
  -H "Authorization: Bearer opk_..." \
  -H "Content-Type: application/json" \
  -d '{
    "dedup_key": "payments-db-down",
    "title": "Payments DB unreachable",
    "body": "Connection refused from api-worker",
    "severity": "critical",
    "service": "payments",
    "links": [{ "label": "Dashboard", "url": "https://grafana.example.com/d/abc" }]
  }'
```

To resolve it when things recover, send the same `dedup_key`:

```bash
curl -X POST https://<your-worker>/v1/events -H "Authorization: Bearer opk_..." \
  -d '{"action": "resolve", "dedup_key": "payments-db-down"}'
```

From another Cloudflare Worker:

```ts
await fetch("https://<your-worker>/v1/events", {
  method: "POST",
  headers: { Authorization: `Bearer ${env.OPENPAGER_KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({ title: "Queue backlog > 10k", severity: "high", service: "ingest", dedup_key: "ingest-backlog" }),
});
```

**Heartbeats for cron jobs.** Create a *Heartbeat* monitor in the app. It gives you a URL:

```bash
# end of your nightly job
curl -fsS -m 10 --retry 3 https://<your-worker>/v1/heartbeat/<token>
# or report a failure explicitly
curl -fsS -m 10 https://<your-worker>/v1/heartbeat/<token>/fail --data "exit code $?"
```

**Other senders:**

| Sender | URL |
|---|---|
| Grafana / Alertmanager | `/v1/integrations/grafana?key=opk_...` |
| PagerDuty Events v2 | `/v2/enqueue`, with the integration key as `routing_key` |

Every endpoint and payload is documented in [docs/api.md](docs/api.md).

## Monitors

Monitors are created in the app, or with `POST /v1/monitors`. A cron runs every minute and checks whichever monitors are due.

| Type | Pages when | Config |
|---|---|---|
| `http` | Status isn't in the expected set, a keyword is missing or present, it's slower than the latency limit, or it times out | `url`, `method`, `expected_status` (`2xx`, `200,301`, `200-399`), `keyword`, `keyword_absent`, `timeout_ms`, `max_latency_ms` |
| `heartbeat` | No ping within interval + grace, or `/fail` is called | `grace_seconds` |
| `cf_worker` | A Worker metric crosses the threshold: `errors`, `error_rate` (%), `requests`, `cpu_p99_ms` | `script_name`, `metric`, `comparator`, `threshold`, `window_minutes` |
| `cf_zone_http` | Zone `5xx_rate`, `5xx_count`, `4xx_rate`, `4xx_count` or `requests` crosses the threshold | `zone_tag`, `metric`, … |
| `cf_analytics_engine` | The SQL's `value` column crosses the threshold | `sql`, `comparator`, `threshold` |
| `cf_graphql` | Any number from a GraphQL Analytics query crosses the threshold | `query`, `variables` (with `{{start}}`, `{{end}}` and `{{accountTag}}` substituted), `value_path` |

`failure_threshold` (default 2) avoids paging on a single blip. Alerts auto-resolve after `recovery_threshold` successful checks.

## Critical alerts

Time-sensitive notifications break through Focus modes, but **not** the silent switch. Critical alerts play sound even when the phone is muted or in Do Not Disturb.

The entitlement belongs to whoever builds the app:
- **Published app (relay mode):** the publisher handles it. Turn on **Settings → Delivery → Critical alerts entitlement granted** if their build has it.
- **Your own build:** follow these steps.

1. [Request it here](https://developer.apple.com/contact/request/notifications-critical-alerts-entitlement/). Describe it as on-call alerting for production incidents.
2. Once it's granted, enable it on your App ID. Uncomment the `critical-alerts` key in `ios/OpenPager/OpenPager.entitlements`.
3. In the app, turn on **Settings → Delivery → Critical alerts entitlement granted**.

Until then, `critical` alerts are delivered as time-sensitive. Escalation (repeat pages) is the backstop.

## Development

```bash
cd worker   # or relay
npm test
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

`npm test` runs the tests inside the real Workers runtime (Miniflare) with a local D1. Code shared by the server and relay (the APNs client and encryption) lives in `shared/`. `npm run dev` starts a local Worker; trigger the cron with `curl "localhost:8787/__scheduled?cron=*+*+*+*+*"`.

Regenerate the app icon and pager sound with:

```bash
python3 scripts/generate_assets.py
```

## Notes and limits

- **Free plan:** a Worker invocation can make 50 subrequests. Each cron run checks at most 40 monitors, and every push to every device counts as a subrequest. With a handful of monitors and one or two phones this is fine. Use Workers Paid for more.
- **Cloudflare's webhook payload differs by alert type.** The adapter reads `name`, `text`, `alert_type`, `policy_id` and `data.*` defensively. A state of "Healthy", "Up" or "Resolved" in the payload resolves the matching open alert. If an alert type isn't mapped well, open an issue with an (anonymised) payload.
- **Retention:** resolved alerts are deleted after 90 days.
- **Security:** integration keys are stored as SHA-256 hashes. All admin calls need `API_TOKEN`. Heartbeat URLs contain a random 144-bit token.

## License

MIT
