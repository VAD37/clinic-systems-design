import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Vitest runs PROJECTS in parallel by default. `unit` and `zalo` touch no shared
    // state, but `integration`, `workflows`, and `crawler` all read/write the SINGLE
    // `clinic_test` Postgres DB — so running them concurrently races (one project
    // TRUNCATE/DELETEs `clients` while another has a seeded patient mid-flight → flaky
    // "no recipient → skipped" / FK failures). A per-project `singleFork` only serializes
    // files WITHIN a project; it does nothing across projects.
    //
    // Fix (Vitest 3 `sequence.groupOrder`): projects with the same groupOrder run
    // concurrently; groups run sequentially from lowest to highest. So the DB-backed
    // projects get distinct ascending groups and never overlap on `clinic_test`, while
    // the no-DB projects stay in the fast parallel group 0. No global serialization — the
    // 500+ pure unit tests still run in parallel.
    //
    //   group 0: unit ∥ zalo        (no clinic_test — safe to parallelize)
    //   group 1: integration        ─┐
    //   group 2: workflows           ├─ shared clinic_test — strictly one at a time
    //   group 3: crawler            ─┘
    projects: [
      {
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts"],
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          name: "workflows",
          include: ["tests/integration/workflows/**/*.test.ts"],
          globalSetup: ["tests/setup/setup-db.ts"],
          sequence: { concurrent: false, groupOrder: 2 },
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
          sequence: { concurrent: false, groupOrder: 1 },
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
          sequence: { concurrent: false, groupOrder: 3 },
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
          sequence: { concurrent: false, groupOrder: 0 },
          fileParallelism: false,
        },
      },
    ],
  },
});
