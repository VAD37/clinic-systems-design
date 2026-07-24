import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    fileParallelism: false,
    projects: [
      {
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "workflows",
          include: ["tests/integration/workflows/**/*.test.ts"],
          globalSetup: ["tests/setup/setup-db.ts"],
          sequence: { concurrent: false },
          fileParallelism: false,
          pool: "forks",
          poolOptions: { forks: { singleFork: true } },
        },
      },
      {
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          // The workflows subdir is owned by the `workflows` project above. Excluding
          // it here stops those files running in BOTH projects, which raced on the
          // shared clinic_test DB (identical fixtures + outbox dedup_keys).
          exclude: ["**/node_modules/**", "**/dist/**", "tests/integration/workflows/**"],
          globalSetup: ["tests/setup/setup-db.ts"],
          sequence: { concurrent: false },
          fileParallelism: false,
          pool: "forks",
          poolOptions: { forks: { singleFork: true } }, // single fork = sequential files (shared DB)
        },
      },
      {
        test: {
          name: "crawler",
          include: ["tests/crawler/**/*.test.ts"],
          globalSetup: ["tests/setup/setup-db.ts"],
          testTimeout: 120_000,
          sequence: { concurrent: false },
          fileParallelism: false,
          pool: "forks",
          poolOptions: { forks: { singleFork: true } }, // single fork = sequential files (shared DB)
        },
      },
      {
        test: {
          name: "zalo",
          include: ["tests/zalo/**/*.test.ts"],
          testTimeout: 30_000,
          sequence: { concurrent: false },
          fileParallelism: false,
        },
      },
    ],
  },
});
