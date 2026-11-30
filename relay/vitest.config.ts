import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            APNS_KEY_ID: "RELAYKEY01",
            APNS_TEAM_ID: "RELAYTEAM1",
            APNS_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
            APNS_BUNDLE_ID: "dev.openpager.official",
            APNS_ORIGIN_OVERRIDE: "https://apns.test",
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/setup.ts"] },
  };
});
