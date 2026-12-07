import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/dist-frame/**",
      "**/node_modules/**",
      "mockup/**",
      "spike/**",
      "data/**",
      ".claude/**",
      "playwright-report/**",
      "test-results/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: [
      "apps/server/**/*.ts",
      "apps/server/**/*.mjs",
      "packages/**/*.ts",
      "packages/**/*.mjs",
      "scripts/**/*.ts",
      "scripts/**/*.mjs",
      "e2e/**/*.ts",
      "*.ts",
      "*.js",
    ],
    languageOptions: { globals: globals.node },
  },
  {
    files: ["apps/web/**/*.{ts,tsx}"],
    languageOptions: { globals: globals.browser },
    plugins: { "react-hooks": reactHooks },
    rules: reactHooks.configs.recommended.rules,
  },
  {
    files: ["apps/web/public/sw.js"],
    languageOptions: { globals: globals.serviceworker },
  },
  {
    // #286: the live tap's AudioWorklet processor (served as it is: the app's CSP allows no blob: script).
    files: ["apps/web/public/meeting-live-tap.js"],
    languageOptions: { globals: globals.audioWorklet },
  },
);
