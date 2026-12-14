import { defineConfig } from "vitest/config";
import path from "node:path";

if (!process.env.TEST_DATABASE_URL) throw new Error("Set TEST_DATABASE_URL to an isolated database ending in _test or _tests.");
const url = new URL(process.env.TEST_DATABASE_URL);
if (!/_tests?$/.test(url.pathname)) throw new Error("PostgreSQL tests require a dedicated _test or _tests database.");
export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "./src") } },
  test: {
    environment: "node",
    // Failure injection changes constraints; suites must run serially on this isolated database.
    fileParallelism: false,
    include: [
      "tests/unit/compliance-ledger.test.ts", "tests/unit/workspace-repository.test.ts", "tests/unit/citelock-repository.test.ts",
      "tests/unit/entitlement.test.ts", "tests/unit/org-license.test.ts", "tests/unit/social-desk.test.ts",
      "tests/unit/social-dispatch.test.ts", "tests/unit/visibility-engine.test.ts",
      "tests/unit/visibility-subjects.test.ts", "tests/unit/citelock-guide.test.ts",
      "tests/unit/inbox-drafts-repository.test.ts",
      "tests/unit/onboarding-repository.test.ts",
      "tests/unit/voice-*.test.ts",
    ],
    // BETA_LIFETIME_CUTOFF: standard post-beta terms on any date; lifetime tests move it.
    env: { DATABASE_URL: url.toString(), BETA_ACCESS_CODES: "", BETA_LIFETIME_CUTOFF: "2000-01-01T00:00:00.000Z", XAI_API_KEY: "", GEMINI_API_KEY: "", OPENAI_API_KEY: "", PERPLEXITY_API_KEY: "", RAPIDAPI_KEY: "" },
    testTimeout: 15000,
  },
});

