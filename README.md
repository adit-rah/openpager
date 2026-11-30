# OpenPager

A self-hosted pager for one person (or a small team). It runs as a **Cloudflare Worker** and sends pages to a **native iOS app**.

- Alerts come in from **Cloudflare Notifications**, your own code (one `fetch`), Grafana/Alertmanager, anything that speaks the **PagerDuty Events v2** format, and **built-in monitors** (HTTP checks, cron heartbeats, Cloudflare Worker/zone metrics, Analytics Engine SQL).
- Pages arrive as loud, **time-sensitive** iOS notifications that break through Focus. **Critical alerts**, which also bypass the silent switch, are supported once Apple grants the entitlement.
- **Acknowledge, snooze or resolve straight from the lock screen.** Un-acked pages repeat until you deal with them.

```
 Cloudflare Notifications ─┐
 Your apps / scripts ──────┤  POST            ┌────────────────────────────┐   APNs   ┌──────────────┐
 Grafana / Alertmanager ───┼────────────────▶ │  OpenPager Worker  (+ D1)  │ ───────▶ │  iOS app     │
 PagerDuty-style senders ──┘                  │  dedup · escalation · cron │ ◀─────── │  ack/resolve │
 Cron jobs ── heartbeat ping ───────────────▶ │  monitors · quiet hours    │   API    └──────────────┘
                                              └────────────────────────────┘
```

> **Why a server and not an app that runs in the background?** iOS doesn't let apps run persistent background processes. Apple Push Notification service (APNs) is the only reliable way to wake a phone, so the Worker holds the logic and the app is a thin client.

## Features

| | |
|---|---|
| **Alert lifecycle** | triggered → acknowledged → resolved. Dedup keys group repeats into one incident and count occurrences. Each alert has a timeline of every page, ack and note. |
| **Escalation** | Re-pages un-acked alerts every *N* minutes (default 5, up to 12 times, or forever). You choose which severities escalate. |
| **Lock-screen actions** | Acknowledge · Snooze 30 min · Snooze 2 h · Resolve (Resolve needs Face ID). |
| **Severity routing** | critical / high / warning / info each map to an iOS interruption level: critical, time-sensitive, normal or silent. |
| **Quiet hours** | Below a chosen severity, alerts arrive silently overnight and don't re-page. |
| **Maintenance windows** | Silence by service, source or title for a set period. |
| **Auto-resolve** | Monitors and Cloudflare health checks resolve their own alerts when they recover. A quiet "✅ Resolved" notification replaces the page. |
| **Storm protection** | Caps pushes per minute. Pages that were held back are retried later. |
| **Monitors** | HTTP (status, keyword, latency), heartbeats (dead-man's switch for cron jobs), Cloudflare Worker error rate/CPU, zone 4xx/5xx rate, Analytics Engine SQL, custom GraphQL Analytics queries. |
| **Integrations** | Cloudflare webhook (`cf-webhook-auth`), native JSON, Grafana/Alertmanager, PagerDuty Events v2. Each sender gets its own integration key, which you can revoke. |
| **App** | Alerts list with search, swipe actions and badge count. Monitor management and settings live in the app, plus a "send test page" button. |

## Setup

You need: a Cloudflare account, Node 20+, an Apple Developer account, a Mac with Xcode 16+, and [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`).

**Nothing deployment-specific is committed.** Your values go in one gitignored file, `openpager.config.json`. `scripts/configure.mjs` generates everything else from it: `worker/wrangler.local.jsonc` and `ios/Config/Local.xcconfig`, both gitignored. Every value can also come from an `OPENPAGER_*` environment variable. The setup is non-interactive and safe to re-run, so a coding agent can do it for you; see [AGENTS.md](AGENTS.md).

### 1. Apple

1. **Pick a bundle ID** such as `com.yourname.openpager`. Create an App ID for it at [developer.apple.com → Identifiers](https://developer.apple.com/account/resources/identifiers/list), and enable **Push Notifications** and **Time Sensitive Notifications**.
2. **Create an APNs key** at Keys → **+** → *Apple Push Notifications service (APNs)*. Download `AuthKey_XXXXXXXXXX.p8` and put it in the repo root (`*.p8` is gitignored). Note the **Key ID** and your **Team ID**.
3. *(Optional)* Request the [Critical Alerts entitlement](https://developer.apple.com/contact/request/notifications-critical-alerts-entitlement/). See [Critical alerts](#critical-alerts).

### 2. Config

```bash
cp openpager.config.example.json openpager.config.json
```

Fill it in. The environment variable for each field is in brackets.

| Field | Env var | Notes |
|---|---|---|
| `apple.team_id` | `OPENPAGER_TEAM_ID` | |
| `apple.bundle_id` | `OPENPAGER_BUNDLE_ID` | |
| `apple.apns_key_id` | `OPENPAGER_APNS_KEY_ID` | |
| `apple.apns_key_path` | `OPENPAGER_APNS_KEY_PATH` | |
| `cloudflare.worker_name` | `OPENPAGER_WORKER_NAME` | Default `openpager` |
| `cloudflare.d1_database_name` | `OPENPAGER_D1_NAME` | Default `openpager` |
| `cloudflare.d1_database_id` | `OPENPAGER_D1_ID` | Leave empty; setup fills it in |
| `cloudflare.account_id` | `OPENPAGER_CF_ACCOUNT_ID` | Optional. Only needed for metric monitors. |

### 3. Worker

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
- generates the local config files
- migrates and deploys
- sets any secrets that are missing: `API_TOKEN` (generated and printed once, for the app) and the APNs key, Key ID and Team ID

Optional flags:
- **Metric monitors:** set `OPENPAGER_CF_API_TOKEN` (a token with **Account Analytics: Read**) before running setup, and it's stored as `CF_API_TOKEN`.
- **`--rotate-api-token`** replaces the app's token.
- **`--update-secrets`** re-uploads the APNs key.

Later deploys are just `npm run deploy`.

### 4. iOS app

```bash
node scripts/configure.mjs --only=ios
cd ios
xcodegen
open OpenPager.xcodeproj
```

The first command writes `ios/Config/Local.xcconfig`. `npm run setup` already does this, so skip it if you ran setup.

Set the signing team **only** through the config. If you pick a team in Xcode's Signing UI, Xcode writes it into the project file, and the `hygiene` CI check will flag it.

Run the app on your iPhone (push doesn't work in the Simulator). Enter your Worker URL and the `API_TOKEN`, then allow notifications. Use **Settings → Send test page** to check it all works.

- **Builds installed from Xcode** register as the APNs *sandbox* environment. **TestFlight and App Store builds** register as *production*. The app detects which one it is and tells the server.
- **Make pages break through Focus:** iOS Settings → Focus → (each mode) → Apps → add OpenPager, or turn on *Time Sensitive Notifications*.

#### Xcode Cloud → TestFlight

`ios/ci_scripts/ci_post_clone.sh` writes `Local.xcconfig` from workflow environment variables, then regenerates the project. The repo only ever holds placeholders.

1. Create the app in **App Store Connect** with your bundle ID. Commit the generated `ios/OpenPager.xcodeproj`; it contains no personal values.
2. In Xcode: **Integrate → Create Workflow…**. Pick the *OpenPager* product, grant Xcode Cloud access to the repo, and link the App Store Connect app.
3. Edit the workflow:
   - **Environment → Environment Variables:** add `OPENPAGER_TEAM_ID` and `OPENPAGER_BUNDLE_ID`.
   - **Start condition:** branch changes on `main`, limited to files in `ios/`.
   - **Action:** Archive (iOS), with deployment preparation set to *TestFlight (Internal Testing Only)*.
   - **Post-action:** TestFlight Internal Testing, with your internal group.
4. Start a build. Xcode Cloud manages signing and build numbers.

TestFlight builds expire after 90 days, so start a build at least that often.

### 5. Send Cloudflare alerts to it

1. In the app, open **Settings → Integrations & keys → +**. Name the key "Cloudflare" and pick a default severity. Copy the key.
2. In the Cloudflare dashboard, go to **Notifications → Destinations → Webhooks → Create**.
   - **URL:** `https://<your-worker>/v1/integrations/cloudflare`
   - **Secret:** the key you copied. Cloudflare sends it in the `cf-webhook-auth` header.
3. Attach that webhook to any notification: health checks, Workers alerts, DDoS, origin errors, SSL, usage-based billing, and so on.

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

Time-sensitive notifications break through Focus modes, but **not** the silent switch. Critical alerts play sound even when the phone is muted or in Do Not Disturb. They need an entitlement from Apple:

1. [Request it here](https://developer.apple.com/contact/request/notifications-critical-alerts-entitlement/). Describe it as on-call alerting for production incidents.
2. Once it's granted, enable it on your App ID. Uncomment the `critical-alerts` key in `ios/OpenPager/OpenPager.entitlements`.
3. In the app, turn on **Settings → Delivery → Critical alerts entitlement granted**.

Until then, `critical` alerts are delivered as time-sensitive. Escalation (repeat pages) is the backstop.

## Development

```bash
cd worker
npm test
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

`npm test` runs the tests inside the real Workers runtime (Miniflare) with a local D1. `npm run dev` starts a local Worker; trigger the cron with `curl "localhost:8787/__scheduled?cron=*+*+*+*+*"`.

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
