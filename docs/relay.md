# OpenPager Relay

The relay lets self-hosted OpenPager servers push to an app build they don't own the APNs key for, such as the App Store app. Whoever publishes that build runs the relay.

## Trust model

| Party | Can see |
|---|---|
| Your OpenPager server | Everything: it's yours |
| Relay operator | The installation ID of your server; the device token; that a notification was sent, its loudness (interruption level, sound) and badge count; an opaque alert UUID; and ciphertext |
| Apple | The same as the relay operator |
| Your phone | Everything, after the Notification Service Extension decrypts it |

How the encryption works:
- **Key:** the app generates a random 256-bit key per device, stores it in the Keychain, and sends it to *your* server over HTTPS when it registers.
- **Sealing:** the server seals `{title, subtitle, body, thread_id}` with AES-256-GCM. The relay never receives the key.
- **Fallback:** if decryption fails (for example, the key was wiped), the phone shows the generic text "New critical alert". Acknowledge/Resolve still work, because the alert ID is sent in the clear.

The relay stores no alert content and keeps no push log. It stores one row per server: an installation ID, a SHA-256 hash of the secret, timestamps and a push counter.

## Protocol

Both endpoints speak JSON.

### `POST /v1/installations`

Returns `201 { "id": "...", "secret": "..." }`.

- Servers call this automatically the first time they push, then store the credentials in their own database.
- Rate limit: 5 per minute per IP.
- Returns `403` if the operator has closed registration.

### `POST /v1/push`

Headers: `Authorization: Bearer <id>.<secret>`

```json
{
  "token": "<hex APNs device token>",
  "environment": "production",
  "priority": 10,
  "collapse_id": "<alert id>",
  "expiration": 1767225600,
  "payload": {
    "aps": { "alert": { "title": "OpenPager", "body": "New critical alert" }, "interruption-level": "time-sensitive",
             "sound": "pager.wav", "category": "OPENPAGER_ALERT", "badge": 1, "mutable-content": 1 },
    "e": "<base64 nonce‖ciphertext‖tag>",
    "alert_id": "<uuid>",
    "kind": "trigger"
  }
}
```

`environment` can be `production` or `sandbox`. `priority` can be `10` or `5`.

Response:

```json
{ "ok": true, "status": 200, "reason": null, "invalid_token": false }
```

`ok`, `status` and `reason` pass through Apple's answer. `invalid_token` is true when the server should stop sending to that device.

**Validation.** The relay rejects anything that isn't a well-formed OpenPager notification:
- Only these `aps` keys are allowed: `alert` (`title`, `subtitle` and `body` only), `sound`, `badge`, `interruption-level`, `relevance-score`, `category` (must be `OPENPAGER_*`), `thread-id` and `mutable-content`.
- Only these top-level keys are allowed: `aps`, `e`, `alert_id`, `kind`, `severity` and `status`.
- The payload must be 4 KB or smaller.
- Expiry is capped at 24 hours.

**Rate limits:**
- 120 pushes per minute per installation
- 30 pushes per minute per device token

Adjust them in `relay/wrangler.jsonc`.

### `GET /health`

Returns:

```json
{ "ok": true, "bundle_id": "...", "registration_open": true }
```

## Operating a relay

```bash
cd relay
npm ci
npm run setup
```

This uses the `apple` and `relay` sections of `openpager.config.json`.

- **Close registration:** set the var `ALLOW_REGISTRATION` to `"false"` in `relay/wrangler.jsonc` and redeploy. Existing servers keep working.
- **List installations:**
  ```bash
  npx wrangler d1 execute DB --remote -c wrangler.local.jsonc --command "SELECT id, created_at, last_used_at, push_count, disabled FROM installations ORDER BY push_count DESC"
  ```
- **Disable an abusive server:**
  ```bash
  npx wrangler d1 execute DB --remote -c wrangler.local.jsonc --command "UPDATE installations SET disabled = 1 WHERE id = '<id>'"
  ```
- **Logs:**
  ```bash
  npm run tail
  ```
- **Cost:** each push is one Worker request plus one D1 write. The free plan covers small deployments comfortably.
