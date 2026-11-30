# Agent guide: deploying OpenPager

This repo is a template. Deploy it for a user by filling one config file and running one script.
**Never commit deployment-specific values** (team ID, bundle ID, D1 ID, account ID, keys, tokens).
The `hygiene` CI workflow enforces this.

## What to ask the user for

| Value | Where they find it |
|---|---|
| Apple Team ID | developer.apple.com → Membership details |
| Bundle ID | The App ID they registered with Push Notifications and Time Sensitive Notifications enabled |
| APNs Key ID + `.p8` file | developer.apple.com → Keys (Apple Push Notifications service) |
| Cloudflare auth | `npx wrangler login` on their machine, or a `CLOUDFLARE_API_TOKEN` with Workers Scripts:Edit and D1:Edit permissions |
| *(optional)* Cloudflare account ID and an Analytics:Read token | Only needed for `cf_*` metric monitors |

## Steps

```bash
cp openpager.config.example.json openpager.config.json   # fill in; .p8 goes in repo root (gitignored)
node scripts/configure.mjs --check                        # validates; exits 1 with a list of problems
cd worker && npm ci && npm test && npm run setup          # idempotent; prints API_TOKEN once
```

- `npm run setup` is non-interactive.
  - It creates or finds the D1 database and writes its id back into `openpager.config.json`.
  - It generates `worker/wrangler.local.jsonc` and `ios/Config/Local.xcconfig`, then migrates and deploys.
  - It only sets secrets that are missing.
- Give the printed `API_TOKEN` to the user for the iOS app. Don't write it to any file.
- Instead of the config file, every value can be passed as an env var (`OPENPAGER_TEAM_ID`, `OPENPAGER_BUNDLE_ID`, `OPENPAGER_APNS_KEY_ID`, `OPENPAGER_APNS_KEY_PATH`, `OPENPAGER_WORKER_NAME`, `OPENPAGER_D1_NAME`, `OPENPAGER_D1_ID`, `OPENPAGER_CF_ACCOUNT_ID`). Env vars win over the file.
- Later deploys: `cd worker && npm run deploy`.

## Verify

```bash
curl -s https://<worker>/health
curl -s -X POST https://<worker>/v1/test -H "Authorization: Bearer $API_TOKEN"
```

The first should return `{"ok":true}`. The second sends a test page. Its JSON response includes the alert's timeline: look for a `notified` event saying "Delivered to N/N device(s)".

## iOS

The iOS build needs a Mac (or Xcode Cloud). Follow README §4.

The Xcode Cloud workflow needs the env vars `OPENPAGER_TEAM_ID` and `OPENPAGER_BUNDLE_ID`. Don't set a team in Xcode's Signing UI.

## Development

`cd worker && npm test` runs the suite in the Workers runtime. See `docs/api.md` for the HTTP API.
