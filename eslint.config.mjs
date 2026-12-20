/**
 * Lint rules: Next.js's recommended web-vitals and TypeScript sets. Research engines are Python services with
 * their own checks, so they are left out here.
 */
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    ".open-next/**",
    ".wrangler/**",
    // Research engines are separate Python services.
    "engines/**",
  ]),
]);

export default eslintConfig;
