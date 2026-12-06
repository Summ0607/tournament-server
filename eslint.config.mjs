import js from "@eslint/js";
import globals from "globals";
import { defineConfig } from "eslint/config";

export default defineConfig([
  {
    files: ["**/*.{js,mjs,cjs}"],
    plugins: { js },
    extends: ["js/recommended"],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
    rules: {
      "no-control-regex": "off",
      "no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          ignoreRestSiblings: true,
          varsIgnorePattern: "^_",
        },
      ],
    },
  },
  { files: ["**/*.js"], languageOptions: { sourceType: "commonjs" } },
  {
    files: ["assets/division-qr.js"],
    languageOptions: { globals: { DivisionRules: "readonly" } },
  },
  {
    files: ["audience-monitor/monitor.js"],
    languageOptions: { globals: { VisualDefinitionRules: "readonly" } },
  },
  {
    files: ["tournament-management/judge-simulation.js"],
    languageOptions: {
      globals: {
        JudgeManagementWorkspace: "readonly",
        JudgeServiceReviewWorkspace: "readonly",
        JudgeAssignmentsWorkspace: "readonly",
        RingJudgesWorkspace: "readonly",
        VolunteersWorkspace: "readonly",
      },
    },
  },
]);
