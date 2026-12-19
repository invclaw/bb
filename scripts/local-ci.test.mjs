import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCheckSteps,
  dedupeTestShards,
  detectUnverifiedPlatforms,
  formatMarkdownReport,
  parseCliArgs,
  splitFilterArgs,
  touchesBbBox,
  touchesForkMaintenance,
} from "./local-ci.mjs";

await test("splitFilterArgs strips single-quoted negation filters cleanly", () => {
  assert.deepEqual(
    splitFilterArgs(
      "--filter='!@bb/server' --filter=@bb/cli --filter='bb-plugin-*'",
    ),
    ["--filter=!@bb/server", "--filter=@bb/cli", "--filter=bb-plugin-*"],
  );
});

await test("dedupeTestShards merges multi-shard server and app entries into one local run", () => {
  const deduped = dedupeTestShards([
    { shard: "server-1", filter: "--filter=@bb/server", mobile: false },
    { shard: "server-2", filter: "--filter=@bb/server", mobile: false },
    { shard: "app-1", filter: "--filter=@bb/app", mobile: false },
    { shard: "app-2", filter: "--filter=@bb/app", mobile: false },
    { shard: "packages-build", filter: "--filter=@bb/desktop", mobile: false },
  ]);
  assert.deepEqual(
    deduped.map((entry) => ({
      label: entry.label,
      filterArgs: entry.filterArgs,
      includesDesktop: entry.includesDesktop,
    })),
    [
      {
        label: "server (2 shards)",
        filterArgs: ["--filter=@bb/server"],
        includesDesktop: false,
      },
      {
        label: "app (2 shards)",
        filterArgs: ["--filter=@bb/app"],
        includesDesktop: false,
      },
      {
        label: "packages-build",
        filterArgs: ["--filter=@bb/desktop"],
        includesDesktop: true,
      },
    ],
  );
});

await test("buildCheckSteps produces lightweight steps for standalone script changes", () => {
  const steps = buildCheckSteps({
    plan: {
      lightweight: true,
      staticNeeded: false,
      sdkBuild: false,
      buildNeeded: false,
      appBuild: false,
      packaging: false,
      forks: false,
      mcpGateway: false,
      renderInvariants: false,
      queryFunctions: false,
      tests: { include: [] },
      "windows-tests": { include: [] },
      reason: "Standalone maintenance or documentation",
    },
    baseRef: "origin/main",
    baseSha: "1111111111111111111111111111111111111111",
    changedFiles: ["scripts/local-ci.mjs"],
    depsChanged: false,
    hasXvfb: false,
    queryArtifactsDir: "/tmp/qf",
  });
  const guards = steps.find((step) => step.id === "plan-guards").args.join(" ");
  assert.match(guards, /node scripts\/check-i18n\.mjs/u);
  assert.match(guards, /node --test [^&]*scripts\/check-i18n\.test\.mjs/u);
  const ids = steps.map((step) => step.id);
  assert.deepEqual(ids, [
    "version-lockstep",
    "plugin-sdk-version",
    "safari",
    "bb-box",
    "plan-guards",
    "lightweight-checks",
    "fork-maintenance",
  ]);
  assert.equal(
    steps.find((step) => step.id === "bb-box")?.skipReason,
    "no bb-box inputs changed",
  );
});

await test("detectUnverifiedPlatforms flags Windows and macOS gaps for desktop changes", () => {
  const gaps = detectUnverifiedPlatforms({
    plan: {
      packaging: true,
      windowsPackaging: true,
      packagingMacos: false,
      "windows-tests": { include: [{ shard: "server-1" }] },
    },
    changedFiles: ["apps/desktop/src/index.ts"],
    hasXvfb: false,
  });
  assert.equal(gaps.length, 3);
  assert.match(gaps[0], /Windows/);
  assert.match(gaps[1], /macOS/);
  assert.match(gaps[2], /xvfb-run/);
});

await test("touchesBbBox, touchesForkMaintenance, parseCliArgs, and formatMarkdownReport work end to end", () => {
  assert.equal(touchesBbBox(["bb-box/platform/src/main.ts"]), true);
  assert.equal(touchesBbBox(["apps/cli/src/index.ts"]), false);
  assert.equal(touchesForkMaintenance(["scripts/local-ci.mjs"]), true);
  assert.equal(touchesForkMaintenance(["docs/ROADMAP.md"]), false);

  const parsed = parseCliArgs([
    "--base",
    "origin/main",
    "--post-pr",
    "103",
    "--dry-run",
  ]);
  assert.equal(parsed.postPr, 103);
  assert.equal(parsed.dryRun, true);
  assert.throws(() => parseCliArgs(["--post-pr", "abc"]), /positive PR number/);

  const md = formatMarkdownReport({
    ok: true,
    headSha: "abcdef0123456789abcdef0123456789abcdef01",
    baseRef: "origin/main",
    baseSha: "1234567890abcdef1234567890abcdef12345678",
    dirty: false,
    planReason: "Affected checks for 2 changed paths",
    durationMs: 12_500,
    nodeVersion: "v24.22.1",
    platform: "linux",
    arch: "x64",
    results: [
      { id: "safari", gate: "safari", status: "passed", durationMs: 2200 },
      {
        id: "bb-box",
        gate: "bb box",
        status: "skipped",
        skipReason: "no bb-box inputs changed",
        durationMs: 0,
      },
    ],
    unverifiedPlatforms: [
      "Windows native tests / desktop packaging cannot run on a Linux host",
    ],
  });
  assert.match(md, /Local Equivalent CI \(PASS\)/);
  assert.match(md, /abcdef0123456789abcdef0123456789abcdef01/);
  assert.match(md, /Unverified Platform Coverage/);
  assert.match(md, /> AGENT GENERATED\s*$/);
});
