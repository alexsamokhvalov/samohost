import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { buildDeployScript } from "../src/app/script.ts";
import { buildStepScript } from "../src/app/build-steps.ts";
import type { AppRecord } from "../src/types.ts";

const TARGET = { sha: "abc1234def5678901234567890abcdef12345678" };

function app(overrides: Partial<AppRecord> = {}): AppRecord {
  return {
    id: "a",
    vmId: "v",
    name: "shop",
    repo: "x/y",
    branch: "main",
    appDir: "/opt/shop/app",
    buildCmd: "npm run build",
    healthUrl: "http://localhost:3000/health",
    serviceUnit: "shop",
    mainHost: "shop.example.com",
    ...overrides,
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("database backup rendering compatibility", () => {
  const cases: Array<[string, AppRecord, typeof TARGET & { tag?: string }, string]> = [
    ["static", app({ kind: "static" }), TARGET, "d839f4329a59b05c1553f391ee60e92306721264d54119d4d249bb0faf01896f"],
    ["static release channel", app({ kind: "static", releaseTagPattern: "v*", releaseTagFormat: "date", releaseCiWorkflow: ".github/workflows/ci.yml" }), { ...TARGET, tag: "v20261125.1" }, "9122f0a0e87c61f51caa681c70d045dccbbf1d8fbbd68bc503e46e918939a165"],
    ["split node without migrate", app({ envFile: "/opt/shop/staging.env" }), TARGET, "a5455d35d26bb7e45c7e688d380d3104cba072630239c6440bd4735736e5f6ad"],
    ["split node without a database", app({ envFile: "/opt/shop/staging.env", migrateCmd: "npm run migrate", dbBackend: "none" }), TARGET, "d758b63e2e7b297b18500bb59feef68d91e27b1c82b2b6d0a41ad072b52edbf5"],
    ["legacy node with migrate", app({ migrateCmd: "npm run migrate" }), TARGET, "48a6240cf7b9dd2e05a24b412c85a0dcccffe9a85e47d7c58c7401df5f0b991d"],
  ];

  for (const [name, record, target, expected] of cases) {
    test(`${name} matches its pinned rendering`, () => {
      expect(sha256(buildDeployScript(record, target))).toBe(expected);
    });
  }

  const noBackupStepScript = () => buildStepScript({
    appName: "shop",
    buildUser: "shop-build",
    runUser: "shop-run",
    appBase: "/opt/shop",
    checkoutDir: "/opt/shop/app",
    envFile: "/opt/shop/staging.env",
    migrateEnvFile: "/opt/shop/migrate.env",
    releaseEnvFile: "/opt/shop/release.env",
    database: "shop",
    tokenFile: "/opt/shop/.gh-token",
    gitSafeConf: "/opt/shop/git-safe.conf",
    buildCmd: "npm run build",
    includeBackup: false,
  });

  /** The step script without what `samohost app settings` added to it. */
  function withoutSettings(text: string): string {
    const lines = text.split("\n");
    const block = lines.findIndex((l) => l.startsWith("# Settings of the app (src/app/settings.ts)"));
    const blockEnd = lines.findIndex((l, i) => i > block && l === "# End of the settings functions.");
    const branches = lines.findIndex((l) => l === "  settings-set)");
    const branchesEnd = lines.findIndex((l) => l === "  install)");
    expect(block).toBeGreaterThan(0);
    expect(blockEnd).toBeGreaterThan(block);
    expect(branchesEnd).toBeGreaterThan(branches);
    // The block ends with its end comment and a blank line.
    expect(lines[blockEnd + 1]).toBe("");
    const kept = [...lines.slice(0, block), ...lines.slice(blockEnd + 2, branches), ...lines.slice(branchesEnd)];
    return kept
      .filter((l) => !l.startsWith("SAMO_ENV="))
      .join("\n")
      .replaceAll("|settings-set|settings-unset|settings-restore|settings-names", "")
      .replaceAll(" -/opt/shop/samo.env -/opt/shop/samo.env.next -/opt/shop/samo.env.prev", "");
  }

  test("split node without migrate: the build steps are the 0a47e89 step script byte for byte", () => {
    expect(sha256(withoutSettings(noBackupStepScript()))).toBe(
      "cd6e67eb158724007db8c441d7436dfdd905b92e6750f6560e7106728b6cdb39",
    );
  });

  test("split node without migrate has the settings step script byte for byte", () => {
    expect(sha256(buildStepScript({
      appName: "shop",
      buildUser: "shop-build",
      runUser: "shop-run",
      appBase: "/opt/shop",
      checkoutDir: "/opt/shop/app",
      envFile: "/opt/shop/staging.env",
      migrateEnvFile: "/opt/shop/migrate.env",
      releaseEnvFile: "/opt/shop/release.env",
      database: "shop",
      tokenFile: "/opt/shop/.gh-token",
      gitSafeConf: "/opt/shop/git-safe.conf",
      buildCmd: "npm run build",
      includeBackup: false,
    }))).toBe("72c84407983f8bf8250e3eeb9d853f57a0c89d571f8bb3210d3eb88687c6a577");
  });
});
