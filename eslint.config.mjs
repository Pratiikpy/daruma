// One lint for the whole repository: the recommended JavaScript and TypeScript rules, the rules of hooks for the web
// app, and a ban on non-null assertions in new code.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import { readFileSync } from "node:fs";

// A non-null assertion (`x!`) tells the compiler a value is there without checking it. Code says why instead: a
// checked value, or an invariant checked at run time. Files allowed to hold one are listed; the list starts empty.
const nonNullAllowed = JSON.parse(readFileSync(new URL("./lint/non-null-allowed.json", import.meta.url), "utf8"));

export default tseslint.config(
  {
    ignores: [
      ".claude/**",
      "**/dist/**",
      "**/node_modules/**",
      "**/coverage/**",
      "contracts/**",
      "core/**",
      ".venv/**",
      "**/.next/**",
      "**/next-env.d.ts",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx,mts}"],
    ignores: ["**/*.test.ts", "**/*.test.tsx", "**/*.test.mts", "**/test/**", ...nonNullAllowed],
    rules: { "@typescript-eslint/no-non-null-assertion": "error" },
  },
  {
    files: ["**/*.{ts,tsx,mts,js,mjs,cjs}"],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      // an effect that reads a value it does not list runs on stale data
      "react-hooks/exhaustive-deps": "error",
      // a leading underscore names what is set aside on purpose: `const { gone: _gone, ...rest } = x`
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
          caughtErrors: "none",
        },
      ],
      // terminal colour codes and untrusted text are cleaned of control characters on purpose, and those patterns
      // have to name them
      "no-control-regex": "off",
    },
  },
  // CommonJS config files load their neighbours with require()
  { files: ["**/*.cjs"], rules: { "@typescript-eslint/no-require-imports": "off" } },
);
