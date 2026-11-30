import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  // Throwaway P-256 key so the APNs JWT signing path runs for real in tests.
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            TEST_APNS_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString(),
            API_TOKEN: "test-admin-token-0123456789",
            PUSH_MODE: "direct",
            APNS_KEY_ID: "ABC123DEFG",
            APNS_TEAM_ID: "TEAM123456",
            APNS_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
            APNS_BUNDLE_ID: "dev.openpager.test",
            APNS_ORIGIN_OVERRIDE: "https://apns.test",
            CF_API_TOKEN: "cf-test-token",
            CF_ACCOUNT_ID: "acct123",
            CF_API_ORIGIN_OVERRIDE: "https://cfapi.test",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
    },
  };
});
