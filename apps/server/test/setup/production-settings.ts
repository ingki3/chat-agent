/**
 * The two settings every production-mode test and the e2e server run with (#401): `loadConfig` refuses production
 * without real ones, and `.test` is a reserved domain it takes. Free of package imports, like no-external-keys.ts.
 */
export const PRODUCTION_SETTINGS = {
  PUBLIC_HOST: "chat.app.test",
  ADMIN_EMAIL: "admin@app.test",
} as const;
