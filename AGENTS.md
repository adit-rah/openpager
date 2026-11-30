# Agent guide: deploying OpenPager

This repo is a template. Deploy it for a user by filling one config file and running one script per component.
**Never commit deployment-specific values** (team ID, bundle ID, D1 IDs, account ID, relay URL, keys, tokens). The `hygiene` CI workflow enforces this.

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
- **Env vars can replace the config file.** Every value can be passed as an env var instead: `OPENPAGER_PUSH_MODE`, `OPENPAGER_RELAY_URL`, `OPENPAGER_TEAM_ID`, `OPENPAGER_BUNDLE_ID`, `OPENPAGER_APNS_KEY_ID`, `OPENPAGER_APNS_KEY_PATH`, `OPENPAGER_WORKER_NAME`, `OPENPAGER_D1_NAME`, `OPENPAGER_D1_ID`, `OPENPAGER_CF_ACCOUNT_ID`, `OPENPAGER_RELAY_WORKER_NAME`, `OPENPAGER_RELAY_D1_NAME`, `OPENPAGER_RELAY_D1_ID`. Env vars win over the file.
- **Later deploys:** `npm run deploy` in that folder.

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
