# OpenPager API

Base URL: your Worker, e.g. `https://openpager.you.workers.dev`. All bodies are JSON. Timestamps are **unix epoch milliseconds**. Errors look like `{ "error": "message" }` with a 4xx or 5xx status.

## Auth

| Kind | Used for | How to send it |
|---|---|---|
| **Admin token** (`API_TOKEN` secret) | Everything under "Admin" below, plus ingest | `Authorization: Bearer <token>` |
| **Integration key** (`opk_…`) | Ingest endpoints only | `Authorization: Bearer <key>`, `cf-webhook-auth: <key>`, `X-OpenPager-Key: <key>`, `?key=<key>`, or `routing_key` in a PagerDuty-style body |
| **Heartbeat token** | Heartbeat pings | Part of the URL |

## Ingest

### `POST /v1/events`

Native format. Send one event, an array, or `{ "events": [...] }` (up to 100 per request).

| Field | Type | Notes |
|---|---|---|
| `action` | `trigger` \| `acknowledge` \| `resolve` | Default `trigger` |
| `dedup_key` | string | Optional for `trigger`, required for the other actions. Events with the same key update the open alert instead of creating a new one. |
| `title` | string | Required for `trigger` |
| `body` | string | |
| `severity` | `critical` \| `high` \| `warning` \| `info` | Common synonyms also work: `p1`, `sev2`, `error`, `warn`, … |
| `service` | string | Groups notifications and can be matched by silences |
| `source` | string | Default `api` |
| `links` | `[{ "label", "url" }]` | Shown as buttons in the app |
| `details` | object | Arbitrary JSON, shown in the app |

Response `202`:

```json
{ "ok": true, "results": [{ "action": "trigger", "dedup_key": "...", "alert_id": "...", "created": true }] }
```

### `POST /v1/integrations/cloudflare`

Target for a Cloudflare Notifications webhook. Put the integration key in the destination's **Secret** field. Optional query parameters: `severity`, `service`.

### `POST /v1/integrations/grafana`, `POST /v1/integrations/alertmanager`

The Alertmanager webhook format, which Grafana alerting also uses. `status: resolved` resolves the alert. Each alert's `fingerprint` is used as its dedup key, and `labels.severity` sets the severity.

### `POST /v2/enqueue`, `POST /v1/integrations/pagerduty`

Compatible with the PagerDuty Events API v2. Use the integration key as `routing_key`. Returns `{ "status": "success", "message": "Event processed", "dedup_key": "..." }`.

### `GET|POST|HEAD /v1/heartbeat/:token` and `/v1/heartbeat/:token/fail`

Records a heartbeat, or reports a failure. A POST body, or `?msg=`, is recorded as the message.

## Admin

| Method & path | Description |
|---|---|
| `GET /v1/config` | Server version, `push_mode` (`direct` \| `relay` \| `none`), `push_configured`, `relay_url`, `apns_bundle_id` (direct mode only), and whether the Cloudflare API is configured |
| `GET /v1/summary` | Counts: `triggered`, `acknowledged`, `monitors_failing`, `monitors_total` |
| `GET /v1/alerts?status=open\|triggered\|acknowledged\|resolved\|all&q=&limit=&before=` | List alerts, newest first. To get the next page, pass the response's `next_before` as `before`. |
| `POST /v1/alerts` | Create alerts, same body as `/v1/events` |
| `GET /v1/alerts/:id` | `{ alert, events }`, where `events` is the timeline |
| `POST /v1/alerts/:id/acknowledge` | Stops re-paging |
| `POST /v1/alerts/:id/unacknowledge` | Back to triggered |
| `POST /v1/alerts/:id/resolve` | Body: `{ "note"? }` |
| `POST /v1/alerts/:id/snooze` | Body: `{ "minutes": 30 }`. Acknowledges the alert, then pages again when the snooze ends. |
| `POST /v1/alerts/:id/notes` | Body: `{ "message" }` |
| `POST /v1/alerts/acknowledge-all` | |
| `POST /v1/test` | Body: `{ "severity"?, "title"? }`. Sends a test page. |
| `GET /v1/devices` · `POST /v1/devices` · `PATCH /v1/devices/:id` · `DELETE /v1/devices/:id` | The iOS app registers itself with `POST /v1/devices` and `{ token, name, environment: "sandbox"\|"production", push_key }`. `push_key` is a base64 32-byte AES key used to end-to-end encrypt notification text. Responses never include the token or the key. |
| `GET /v1/monitors` · `POST /v1/monitors` · `GET/PATCH/DELETE /v1/monitors/:id` | See below |
| `POST /v1/monitors/:id/run` | Run a check now. Returns `{ result: { ok, message, value }, monitor }`. |
| `GET /v1/silences` · `POST /v1/silences` · `DELETE /v1/silences/:id` | Maintenance windows |
| `GET /v1/integration-keys` · `POST /v1/integration-keys` · `DELETE /v1/integration-keys/:id` | The plaintext key is returned only by `POST` |
| `GET /v1/settings` · `PUT/PATCH /v1/settings` | Partial updates are merged into the current settings |

### Monitor body

```json
{
  "name": "API error rate",
  "type": "cf_worker",
  "config": { "script_name": "api", "metric": "error_rate", "comparator": ">", "threshold": 5, "window_minutes": 10 },
  "interval_seconds": 60,
  "failure_threshold": 2,
  "recovery_threshold": 1,
  "severity": "critical",
  "service": "api",
  "auto_resolve": true,
  "enabled": true
}
```

The README lists every type's config. For a heartbeat monitor, `interval_seconds` is how often a ping is expected, and the response includes `heartbeat_url`.

### Silence body

```json
{ "comment": "Deploying v2", "duration_minutes": 30, "matcher": { "service": "web" } }
```

The matcher can use any of `service`, `source`, `severity`, `monitor_id` and `title_contains`. An empty matcher silences everything. Instead of `duration_minutes`, you can give `starts_at` and `ends_at`.

### Settings

```json
{
  "escalation": { "enabled": true, "repeat_interval_minutes": 5, "max_repeats": 12, "severities": ["critical", "high"] },
  "quiet_hours": { "enabled": false, "start": "22:00", "end": "07:00", "timezone": "America/New_York", "min_severity": "high" },
  "routing": { "critical": "critical", "high": "time-sensitive", "warning": "active", "info": "passive" },
  "critical_alerts_enabled": false,
  "critical_volume": 1.0,
  "sound": "pager.wav",
  "notify_on_resolve": true,
  "max_pushes_per_minute": 30
}
```

- `max_repeats: 0` means re-page until acknowledged.
- `critical` routing only takes effect when `critical_alerts_enabled` is true. Otherwise those alerts are sent as `time-sensitive`.

## Push payload

The iOS app receives this payload. It's useful if you build your own client.

For devices that registered a `push_key`, `aps.alert` holds only generic text and `aps["mutable-content"]` is `1`. The real `{title, subtitle, body, thread_id}` arrive in `e`:
- **Format:** base64 of `nonce(12) ‖ ciphertext ‖ tag(16)`, sealed with AES-256-GCM. This is CryptoKit's `AES.GCM.SealedBox(combined:)`.
- **Removed from the clear:** `thread-id`, `severity` and `status`.

See [relay.md](relay.md). This is the payload for a device without a key:

```json
{
  "aps": {
    "alert": { "title": "Payments DB unreachable", "subtitle": "🔴 CRITICAL · payments", "body": "Connection refused" },
    "interruption-level": "time-sensitive",
    "sound": "pager.wav",
    "category": "OPENPAGER_ALERT",
    "thread-id": "payments",
    "badge": 1
  },
  "alert_id": "…", "severity": "critical", "status": "triggered", "kind": "trigger"
}
```

- `kind` is one of `trigger`, `repeat`, `unsnooze`, `resolve` or `test`.
- Every notification for an alert uses the alert ID as its `apns-collapse-id`, so repeats and the resolve message replace the earlier notification instead of stacking.
