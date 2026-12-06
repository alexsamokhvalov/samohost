/**
 * `samohost app` command family (SPEC-DELTA §3 "app module").
 *
 * Subcommands:
 *   register   — write an AppRecord (offline; no network, no SSH).
 *   plan       — print the deploy script for a SHA (offline; like `preview`).
 *   deploy     — resolve SHA, run the CI gate, push the deploy script over ONE
 *                SSH connection, parse phase markers, update AppRecord state.
 *   status     — print an app record + its deploy bookkeeping (offline).
 *   bootstrap  — print the ONE-TIME OS bootstrap script (PR-A1: runtimes,
 *                OS user, /opt layout, sudoers, MAIN unit, sshd, Caddy).
 *
 * The deploy path's effects (resolve-sha fetch, CI-gate fetch, SSH spawn,
 * clock) are all injected so the whole flow is unit-tested offline.
 */

import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { isIP } from "node:net";
import { checkCiGreen, type CiStatus } from "../app/cigate.ts";
import { parseDeployOutcome, rollbackRecordsFailedSha, type DeployOutcome } from "../app/parse.ts";
import { migrateEnvFileOf, releaseEnvFileOf } from "../app/db-layout.ts";
import {
  buildSettingsRemoteScript,
  parseSettingNames,
  parseSettingsInput,
  redactSettingValues,
  settingsPayload,
  type SettingsOp,
} from "../app/settings.ts";
import { buildDeployScript } from "../app/script.ts";
import { buildConfigHealScript } from "../app/heal-script.ts";
import { isValidMainHost } from "../env/script.ts";
import { validateStaticRoot } from "../app/static-root.ts";
import { linuxAppUserError } from "../app/linux-user.ts";
import {
  CANONICAL_RELEASE_CI_WORKFLOW,
  isCanonicalReleaseCiWorkflow,
} from "../app/release-policy.ts";
import {
  buildHostBootstrapScript,
  type HostBootstrapOptions,
} from "../app/bootstrap.ts";
import { AppStore } from "../state/apps.ts";
import { StateStore } from "../state/store.ts";
import { resolveProductionGeneratorSha } from "./generator-stale.ts";
import {
  defaultKnownHostsDir,
  runRemote,
  type RunDeps,
  type SpawnResult,
} from "../ssh/runner.ts";
import { REMOTE_STAGED_SCRIPT_COMMAND } from "../ssh/script-command.ts";
import type { AppRecord, AppSpec, EnvDbBackend, ServiceSpec, RouteSpec, VmRecord } from "../types.ts";
import { parseSamohostToml, validateServicesTopology, validateStaticNoDb } from "../manifest/toml.ts";

// ---------------------------------------------------------------------------
// Parsed inputs (produced by the CLI parser)
// ---------------------------------------------------------------------------

export interface AppRegisterInput {
  vm: string;
  name: string;
  repo: string;
  branch: string;
  appDir: string;
  buildCmd: string;
  serviceUnit: string;
  healthUrl: string;
  /** Public production host for the durable main-env Caddy vhost
   * (field-record-1#117 ITEM C). Absent → host-prep emits no main vhost. */
  mainHost?: string;
  migrateCmd?: string;
  seedCmd?: string;
  envFile?: string;
  /** Repeatable --env-db-var (issue #11): env vars whose DB URLs are rewired
   * per preview env. Absent → the env script defaults to ["DATABASE_URL"]. */
  envDbVars?: string[];
  rlsNonSuperuser: boolean;
  /** Env var holding the NON-superuser URL for the RLS probe (issue #2). */
  rlsUrlVar?: string;
  /**
   * Serve kind (issue #36): `"node"` (default when absent) or `"static"`.
   * Absent = node; all existing AppRecords are valid.
   */
  kind?: "node" | "static";
  /** Repo-relative output directory served by Caddy for static apps. */
  staticRoot?: string;
  /**
   * Persistent DB backend for this app's own production database.
   * `"none"` = app carries no database; preview envs must skip all DB phases.
   * Absent on existing AppRecords; treated as implicitly DB-present.
   * Mirrors {@link AppSpec.dbBackend}.
   */
  dbBackend?: EnvDbBackend;
  /**
   * Per-app default DB backend for auto-created PR-preview envs.
   * When absent, falls back via previewDbBackendFor() in trigger/preview-rebuild.
   * Mirrors {@link AppSpec.previewDbBackend}.
   */
  previewDbBackend?: EnvDbBackend;
  /**
   * OS user that owns the production app checkout and the envs root (created
   * by `samohost app bootstrap --app-user <user>`). When set, env-create runs
   * all git operations as this user via `sudo -u <appUser> GIT_CONFIG_GLOBAL=...`.
   * Mirrors {@link AppSpec.appUser}.
   */
  appUser?: string;

  // ---- Multi-service spec model (additive; absent = legacy single-service) --
  /** Declared services. Mirrors {@link AppSpec.services}. */
  services?: ServiceSpec[];
  /** Caddy routing rules. Mirrors {@link AppSpec.routes}. */
  routes?: RouteSpec[];
  /** Default listener name (required when services is set). Mirrors {@link AppSpec.defaultListener}. */
  defaultListener?: string;
  /** Production main-host Caddy wiring mode. Mirrors {@link AppSpec.mainListen}. */
  mainListen?: "cp-http80" | "tls";
  /**
   * Optional glob pattern for release tags (e.g. `"v*"`). Mirrors
   * {@link AppSpec.releaseTagPattern}.
   *
   * When set, production accepts only real-calendar `vYYYYMMDD.N` release tags
   * on the configured branch, gated by `.github/workflows/ci.yml`.
   */
  releaseTagPattern?: string;
  releaseTagFormat?: "date";
  releaseCiWorkflow?: string;

  /**
   * App-level secret env-var NAMES to auto-generate per preview env (PR-B).
   * Each entry must match ^[A-Z_][A-Z0-9_]*$. No duplicates.
   * Mirrors {@link AppSpec.secrets}.
   */
  secrets?: string[];

  /**
   * Env-var name holding the DB connection URL (e.g. "DATABASE_URL").
   * Required for explicitly DB-backed apps. Mirrors {@link AppSpec.databaseUrlEnv}.
   */
  databaseUrlEnv?: string;
}

/**
 * Input for `app register --from-toml`: the `<vm>` positional arg plus the
 * path to a `.samohost.toml` manifest. The VM is NOT part of the manifest
 * (it is repo-portable; the target VM is supplied at register time).
 *
 * NOTE: the `[provision]` section of the TOML (serverType/location/labels) is
 * parsed and validated but NOT consumed here. It is intended for a future
 * `provision --from-toml` command.
 * TODO(PR-E): wire provision --from-toml to consume the [provision] table.
 */
export interface AppRegisterFromTomlInput {
  vm: string;
  tomlPath: string;
}

export interface AppPlanInput {
  vm: string;
  app: string;
  sha: string;
}

export interface AppDeployInput {
  vm: string;
  app: string;
  /** Explicit SHA to deploy. Mutually exclusive with `ref`. */
  sha?: string;
  /** Git ref to resolve to a SHA via `gh api`. Defaults to the app branch. */
  ref?: string;
  skipCiGate: boolean;
  /** Internal trigger proof that this deploy came from the resolved release tag. */
  releaseTag?: string;
  /** Bypass the known-bad-SHA guard (issue #2: a FALSE rollback brands a good
   * SHA known-bad and wedges redeploys). Logged loudly when used. */
  force?: boolean;
}

export interface AppStatusInput {
  vm: string;
  app: string;
}

export interface AppClearFailedInput {
  vm: string;
  app: string;
}

/**
 * Inputs for `app bootstrap` (PR-A1 OS prep). All HostBootstrapOptions fields
 * plus the VM/app identifiers. `appUser` is required; other opts have defaults.
 */
export interface AppBootstrapInput {
  vm: string;
  app: string;
  appUser: string;
  /**
   * Database name to create on the host. Required for non-static apps and
   * invalid for static apps. When required it MUST be passed explicitly;
   * never derive it from app.name.
   * See HostBootstrapOptions.dbName.
   */
  dbName?: string;
  appBase?: string;
  nodeMajor?: number;
  pgMajor?: number;
  execStart?: string;
  tlsMode?: "acme" | "local";
  /** PR-A2 optional — non-superuser DB role for the RLS URL placeholder. Default "app_user". */
  appDbRole?: string;
  /** PR-A2 optional — value written into SEED_OWNER_LOGIN. Default "owner". */
  seedOwnerLogin?: string;
  /** Source allowed to reach a cp-http80 listener; persisted on provisioned VMs. */
  controlPlaneIp?: string;
}

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

function findVm(store: StateStore, target: string): VmRecord | undefined {
  return store.list().find((r) => r.id === target || r.name === target);
}

// ---------------------------------------------------------------------------
// register
// ---------------------------------------------------------------------------

export function runAppRegister(
  input: AppRegisterInput,
  opts: { json: boolean },
  vmStore: StateStore,
  appStore: AppStore,
  out: (s: string) => void,
  err: (s: string) => void,
): number {
  if (input.appUser !== undefined) {
    const appUserError = linuxAppUserError(input.appUser);
    if (appUserError !== undefined) {
      err(`error: invalid appUser: ${appUserError}`);
      return 1;
    }
  }
  // migrate.env and release.env sit next to a node app's env file: refuse a
  // path with no directory or one of those names here, not first at deploy.
  if (input.envFile !== undefined && input.kind !== "static") {
    try {
      migrateEnvFileOf(input.envFile);
      releaseEnvFileOf(input.envFile);
    } catch (e) {
      err(`error: invalid envFile: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  }
  const vm = findVm(vmStore, input.vm);
  if (vm === undefined) {
    err(`error: VM not found in state: ${input.vm}`);
    return 1;
  }
  if (input.releaseTagPattern !== undefined &&
      (input.releaseTagFormat !== "date" || !isCanonicalReleaseCiWorkflow(input.releaseCiWorkflow))) {
    err(
      "error: releaseTagPattern requires releaseTagFormat='date' and " +
      `releaseCiWorkflow='${CANONICAL_RELEASE_CI_WORKFLOW}'`,
    );
    return 1;
  }
  if (input.releaseCiWorkflow !== undefined &&
      !isCanonicalReleaseCiWorkflow(input.releaseCiWorkflow)) {
    err(
      `error: releaseCiWorkflow must be the canonical trusted workflow path ` +
      `'${CANONICAL_RELEASE_CI_WORKFLOW}'`,
    );
    return 1;
  }
  if (input.mainHost !== undefined && !isValidMainHost(input.mainHost)) {
    err(`error: mainHost ${JSON.stringify(input.mainHost)} is not a dotted lowercase DNS name like "app.example.com"`);
    return 1;
  }
  if (input.kind === "static" && input.releaseTagPattern !== undefined && input.mainHost === undefined) {
    err("error: a static release-channel app requires mainHost for an owned production vhost");
    return 1;
  }
  try {
    validateStaticRoot(input.staticRoot, input.kind);
  } catch (error) {
    err(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  // Static-no-DB guard: a kind=static app never runs migrations in either path
  // (env-create uses buildStaticEnvCreateScript which has no migrate phase;
  // prod deploy's migrate block is inside the node-only else branch). Reject
  // the incoherent combo loudly here so a programmatic caller cannot persist a
  // silent-drift AppRecord. Uses the same shared predicate as parseSamohostToml.
  {
    const staticNoDbErrors: string[] = [];
    validateStaticNoDb(
      {
        kind: input.kind,
        migrateCmd: input.migrateCmd,
        dbBackend: input.dbBackend,
        previewDbBackend: input.previewDbBackend,
        databaseUrlEnv: input.databaseUrlEnv,
        envDbVars: input.envDbVars,
      },
      staticNoDbErrors,
    );
    if (staticNoDbErrors.length > 0) {
      err(`error: kind=static app declares DB field(s) — ${staticNoDbErrors.join("; ")}`);
      return 1;
    }
  }

  // Fix 6a: validate service topology on the programmatic path too.
  // The TOML path runs the same check via parseSamohostToml. Without this guard,
  // `app register` (called from CLI flags or other code) could persist an AppRecord
  // with a dangling defaultListener or routes-without-services, causing a runtime
  // error in servicesOf() or in the Caddy config writer.
  if (input.services !== undefined || input.routes !== undefined || input.defaultListener !== undefined) {
    const topologyErrors: string[] = [];
    validateServicesTopology(
      input.services,
      input.routes,
      input.defaultListener,
      topologyErrors,
    );
    if (topologyErrors.length > 0) {
      err(`error: service topology validation failed (${topologyErrors.length} error(s)):`);
      for (const msg of topologyErrors) {
        err(`  - ${msg}`);
      }
      return 1;
    }
  }

  const spec: AppSpec = {
    name: input.name,
    repo: input.repo,
    branch: input.branch,
    appDir: input.appDir,
    buildCmd: input.buildCmd,
    healthUrl: input.healthUrl,
    serviceUnit: input.serviceUnit,
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.staticRoot !== undefined ? { staticRoot: input.staticRoot } : {}),
    ...(input.mainHost !== undefined ? { mainHost: input.mainHost } : {}),
    ...(input.migrateCmd !== undefined ? { migrateCmd: input.migrateCmd } : {}),
    ...(input.seedCmd !== undefined ? { seedCmd: input.seedCmd } : {}),
    ...(input.envFile !== undefined ? { envFile: input.envFile } : {}),
    ...(input.envDbVars !== undefined && input.envDbVars.length > 0
      ? { envDbVars: input.envDbVars }
      : {}),
    ...(input.rlsUrlVar !== undefined ? { rlsUrlVar: input.rlsUrlVar } : {}),
    ...(input.rlsNonSuperuser
      ? { assertions: { rlsNonSuperuser: true } }
      : {}),
    ...(input.dbBackend !== undefined ? { dbBackend: input.dbBackend } : {}),
    ...(input.previewDbBackend !== undefined ? { previewDbBackend: input.previewDbBackend } : {}),
    ...(input.appUser !== undefined ? { appUser: input.appUser } : {}),
    // Multi-service spec model (additive; absent = legacy single-service)
    ...(input.services !== undefined ? { services: input.services } : {}),
    ...(input.routes !== undefined ? { routes: input.routes } : {}),
    ...(input.defaultListener !== undefined ? { defaultListener: input.defaultListener } : {}),
    ...(input.mainListen !== undefined ? { mainListen: input.mainListen } : {}),
    ...(input.releaseTagPattern !== undefined ? { releaseTagPattern: input.releaseTagPattern } : {}),
    ...(input.releaseTagFormat !== undefined ? { releaseTagFormat: input.releaseTagFormat } : {}),
    ...(input.releaseCiWorkflow !== undefined ? { releaseCiWorkflow: input.releaseCiWorkflow } : {}),
    // PR-B/PR-C schema: accepted + persisted; secret generation and DB URL rewriting
    // are separate, not-yet-shipped features.
    ...(input.secrets !== undefined ? { secrets: input.secrets } : {}),
    ...(input.databaseUrlEnv !== undefined ? { databaseUrlEnv: input.databaseUrlEnv } : {}),
  };

  const existing = appStore.get(vm.id, input.name);
  // A register that changes the serve kind (static to node or back) starts a
  // new deploy history: the deployed and failed commits, the release tag
  // cursor and its initialized flag of the old kind are dropped. A failed
  // static deploy of a commit says nothing about a node deploy of it, and a
  // static deployedSha would make `trigger run` report the first node release
  // as up-to-date or baseline it instead of deploying it.
  const sameKind = existing !== undefined && (existing.kind ?? "node") === (input.kind ?? "node");
  const kept = sameKind ? existing : undefined;
  const record: AppRecord = {
    ...spec,
    id: existing?.id ?? crypto.randomUUID(),
    vmId: vm.id,
    // Preserve deploy bookkeeping across a re-register of the same app.
    ...(kept?.deployedSha !== undefined
      ? { deployedSha: kept.deployedSha }
      : {}),
    ...(kept?.failedSha !== undefined
      ? { failedSha: kept.failedSha }
      : {}),
    ...(existing?.lastDeployAt !== undefined
      ? { lastDeployAt: existing.lastDeployAt }
      : {}),
    // Phase 1: preserve generatorSha so a re-register doesn't wipe staleness
    // tracking (operator flag-update runs are very common).
    ...(existing?.generatorSha !== undefined
      ? { generatorSha: existing.generatorSha }
      : {}),
    ...(kept?.releaseTagPattern === input.releaseTagPattern &&
    kept?.releaseTagFormat === input.releaseTagFormat &&
    kept?.releaseCiWorkflow === input.releaseCiWorkflow &&
    kept?.releaseTagCursor !== undefined
      ? { releaseTagCursor: kept.releaseTagCursor }
      : {}),
    ...(kept?.releaseTagPattern === input.releaseTagPattern &&
    kept?.releaseTagFormat === input.releaseTagFormat &&
    kept?.releaseCiWorkflow === input.releaseCiWorkflow &&
    kept?.releaseTagChannelInitialized === true
      ? { releaseTagChannelInitialized: true }
      : {}),
  };

  const saved = appStore.upsert(record);
  if (opts.json) {
    out(JSON.stringify(saved, null, 2));
  } else {
    out(
      `registered app ${saved.name} on vm ${vm.name} ` +
        `(repo ${saved.repo}@${saved.branch}, unit ${saved.serviceUnit}, id=${saved.id})`,
    );
  }
  return 0;
}

// ---------------------------------------------------------------------------
// register --from-toml
// ---------------------------------------------------------------------------

/**
 * Read a `.samohost.toml` manifest from `input.tomlPath`, parse + validate it,
 * then delegate to {@link runAppRegister} to write the AppRecord.
 *
 * Fail-closed: if the file cannot be read or the manifest is invalid, prints
 * all errors to stderr and returns 1 without persisting anything.
 *
 * The `[provision]` table in the manifest is parsed and validated but NOT
 * consumed here (it targets a future `provision --from-toml` command).
 *
 * @see AppRegisterFromTomlInput
 */
export function runAppRegisterFromToml(
  input: AppRegisterFromTomlInput,
  opts: { json: boolean },
  vmStore: StateStore,
  appStore: AppStore,
  out: (s: string) => void,
  err: (s: string) => void,
): number {
  // ---- read file -----------------------------------------------------------
  let text: string;
  try {
    text = readFileSync(input.tomlPath, "utf8");
  } catch (e) {
    err(
      `error: cannot read manifest file ${input.tomlPath}: ` +
        `${e instanceof Error ? e.message : String(e)}`,
    );
    return 1;
  }

  // ---- parse + validate ---------------------------------------------------
  const result = parseSamohostToml(text);
  if (!result.ok) {
    err(`error: manifest validation failed (${result.errors.length} error(s)):`);
    for (const msg of result.errors) {
      err(`  - ${msg}`);
    }
    return 1;
  }

  // ---- build AppRegisterInput from manifest --------------------------------
  const { app } = result;
  const registerInput: AppRegisterInput = {
    vm: input.vm,
    name: app.name,
    repo: app.repo,
    branch: app.branch,
    appDir: app.appDir,
    buildCmd: app.buildCmd,
    serviceUnit: app.serviceUnit,
    healthUrl: app.healthUrl,
    rlsNonSuperuser: app.rlsNonSuperuser === true,
    ...(app.kind !== undefined ? { kind: app.kind } : {}),
    ...(app.staticRoot !== undefined ? { staticRoot: app.staticRoot } : {}),
    ...(app.migrateCmd !== undefined ? { migrateCmd: app.migrateCmd } : {}),
    ...(app.seedCmd !== undefined ? { seedCmd: app.seedCmd } : {}),
    ...(app.envFile !== undefined ? { envFile: app.envFile } : {}),
    ...(app.mainHost !== undefined ? { mainHost: app.mainHost } : {}),
    ...(app.rlsUrlVar !== undefined ? { rlsUrlVar: app.rlsUrlVar } : {}),
    ...(app.envDbVars !== undefined ? { envDbVars: app.envDbVars } : {}),
    ...(app.dbBackend !== undefined ? { dbBackend: app.dbBackend } : {}),
    ...(app.previewDbBackend !== undefined ? { previewDbBackend: app.previewDbBackend } : {}),
    ...(app.appUser !== undefined ? { appUser: app.appUser } : {}),
    // Multi-service spec model (additive; absent = legacy single-service)
    ...(app.services !== undefined ? { services: app.services } : {}),
    ...(app.routes !== undefined ? { routes: app.routes } : {}),
    ...(app.defaultListener !== undefined ? { defaultListener: app.defaultListener } : {}),
    ...(app.mainListen !== undefined ? { mainListen: app.mainListen } : {}),
    ...(app.releaseTagPattern !== undefined ? { releaseTagPattern: app.releaseTagPattern } : {}),
    ...(app.releaseTagFormat !== undefined ? { releaseTagFormat: app.releaseTagFormat } : {}),
    ...(app.releaseCiWorkflow !== undefined ? { releaseCiWorkflow: app.releaseCiWorkflow } : {}),
    ...(app.secrets !== undefined ? { secrets: app.secrets } : {}),
    ...(app.databaseUrlEnv !== undefined ? { databaseUrlEnv: app.databaseUrlEnv } : {}),
  };

  return runAppRegister(registerInput, opts, vmStore, appStore, out, err);
}

// ---------------------------------------------------------------------------
// plan
// ---------------------------------------------------------------------------

export function runAppPlan(
  input: AppPlanInput,
  _opts: { json: boolean },
  vmStore: StateStore,
  appStore: AppStore,
  out: (s: string) => void,
  err: (s: string) => void,
): number {
  const vm = findVm(vmStore, input.vm);
  if (vm === undefined) {
    err(`error: VM not found in state: ${input.vm}`);
    return 1;
  }
  const app = appStore.get(vm.id, input.app);
  if (app === undefined) {
    err(`error: app not found on vm ${vm.name}: ${input.app}`);
    return 1;
  }
  out(buildDeployScript(app, { sha: input.sha }));
  return 0;
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

export function runAppStatus(
  input: AppStatusInput,
  opts: {
    json: boolean;
    /**
     * Phase 1: the current samohost generator SHA to compare against the
     * app's stored generatorSha. When supplied, the non-JSON output includes
     * a `gen: current | STALE | legacy` line. Absent = line is omitted
     * (backward-compat for callers that do not inject this dep).
     */
    currentGeneratorSha?: string;
  },
  vmStore: StateStore,
  appStore: AppStore,
  out: (s: string) => void,
  err: (s: string) => void,
): number {
  const vm = findVm(vmStore, input.vm);
  if (vm === undefined) {
    err(`error: VM not found in state: ${input.vm}`);
    return 1;
  }
  const app = appStore.get(vm.id, input.app);
  if (app === undefined) {
    err(`error: app not found on vm ${vm.name}: ${input.app}`);
    return 1;
  }
  if (opts.json) {
    out(JSON.stringify(app, null, 2));
    return 0;
  }
  // Phase 1: derive gen column value when currentGeneratorSha is available.
  let genLabel: string | undefined;
  if (opts.currentGeneratorSha !== undefined) {
    if (app.generatorSha === undefined) {
      genLabel = "legacy";
    } else if (app.generatorSha === opts.currentGeneratorSha) {
      genLabel = "current";
    } else {
      genLabel = "STALE";
    }
  }
  out(
    [
      `app: ${app.name}`,
      `vm: ${vm.name}`,
      `repo: ${app.repo}@${app.branch}`,
      `app_dir: ${app.appDir}`,
      `service_unit: ${app.serviceUnit}`,
      `health_url: ${app.healthUrl}`,
      `main_host: ${app.mainHost ?? "-"}`,
      `deployed_sha: ${app.deployedSha ?? "-"}`,
      `failed_sha: ${app.failedSha ?? "-"}`,
      `last_deploy_at: ${app.lastDeployAt ?? "-"}`,
      ...(genLabel !== undefined ? [`gen: ${genLabel}`] : []),
    ].join("\n"),
  );
  return 0;
}

// ---------------------------------------------------------------------------
// clear-failed
// ---------------------------------------------------------------------------

/**
 * Operator escape hatch (issue #2 downstream finding): a rollback — even a
 * FALSE one caused by a probe defect — records the deployed SHA as failedSha,
 * and the known-bad-SHA guard then refuses every redeploy of it. This clears
 * the record so the SHA can be deployed again. Offline; touches only samohost
 * state, never the VM.
 */
export function runAppClearFailed(
  input: AppClearFailedInput,
  opts: { json: boolean },
  vmStore: StateStore,
  appStore: AppStore,
  out: (s: string) => void,
  err: (s: string) => void,
): number {
  const vm = findVm(vmStore, input.vm);
  if (vm === undefined) {
    err(`error: VM not found in state: ${input.vm}`);
    return 1;
  }
  const app = appStore.get(vm.id, input.app);
  if (app === undefined) {
    err(`error: app not found on vm ${vm.name}: ${input.app}`);
    return 1;
  }

  if (app.failedSha === undefined) {
    if (opts.json) {
      out(JSON.stringify(app, null, 2));
    } else {
      out(
        `app ${app.name} on vm ${vm.name} has no failedSha recorded — nothing to clear`,
      );
    }
    return 0;
  }

  const cleared = app.failedSha;
  const updated: AppRecord = { ...app };
  delete updated.failedSha;
  const saved = appStore.upsert(updated);

  if (opts.json) {
    out(JSON.stringify(saved, null, 2));
  } else {
    out(
      `cleared failedSha ${cleared} for app ${app.name} on vm ${vm.name} — ` +
        `the known-bad-SHA guard will no longer refuse deploys of this commit`,
    );
  }
  return 0;
}

// ---------------------------------------------------------------------------
// bootstrap (PR-A1)
// ---------------------------------------------------------------------------

/**
 * Print the ONE-TIME OS bootstrap script for operator review and application.
 *
 * Resolves the AppRecord from state (same lookup pattern as `env plan
 * --host-prep`), builds the bootstrap script via {@link buildHostBootstrapScript},
 * and prints it to stdout. The operator reviews and applies it with root;
 * samohost NEVER auto-executes this script.
 *
 * Scope (PR-A1): runtimes (Node/PG/Caddy), app OS user, /opt layout, sudoers,
 * MAIN systemd unit, sshd AllowUsers drop-in, Caddy base config.
 * Scope (PR-A2, non-static apps): DB bootstrap + createdb (dbName required
 * and explicit), base env file seeding, full token-safe repo clone, extended
 * self-check table. Static apps skip every DB/env bootstrap section.
 */
export function runAppBootstrap(
  input: AppBootstrapInput,
  vmStore: StateStore,
  appStore: AppStore,
  out: (s: string) => void,
  err: (s: string) => void,
): number {
  const vm = findVm(vmStore, input.vm);
  if (vm === undefined) {
    err(`error: VM not found in state: ${input.vm}`);
    return 1;
  }
  const app = appStore.get(vm.id, input.app);
  if (app === undefined) {
    err(`error: app not found on vm ${vm.name}: ${input.app}`);
    return 1;
  }
  if (app.kind === "static" && input.dbName !== undefined) {
    err("error: --db-name is not valid for a static app; static bootstrap creates no database");
    return 1;
  }
  if (app.kind !== "static" && input.dbName === undefined) {
    err("error: a non-static app bootstrap requires --db-name <name> (explicit; never derived)");
    return 1;
  }
  if (input.controlPlaneIp !== undefined && app.mainListen !== "cp-http80") {
    err("error: --control-plane-ip is only valid for cp-http80 apps");
    return 1;
  }
  // Heal and host-prep use the address recorded for the VM; bootstrap must
  // render the same one into TRUSTED_PROXIES and the firewall rule.
  if (
    app.mainListen === "cp-http80" &&
    input.controlPlaneIp !== undefined &&
    vm.controlPlaneIp !== undefined &&
    input.controlPlaneIp !== vm.controlPlaneIp
  ) {
    err(
      `error: --control-plane-ip ${input.controlPlaneIp} differs from the control-plane IP recorded for vm ` +
        `${vm.name} (${vm.controlPlaneIp}); heal and host-prep use the recorded one`,
    );
    return 1;
  }
  const controlPlaneIp = app.mainListen === "cp-http80"
    ? input.controlPlaneIp ?? vm.controlPlaneIp
    : input.controlPlaneIp;
  if (app.mainListen === "cp-http80" && controlPlaneIp === undefined) {
    err(
      "error: cp-http80 bootstrap requires --control-plane-ip <ip> " +
        "(or a control-plane IP recorded during provision)",
    );
    return 1;
  }
  if (controlPlaneIp !== undefined && isIP(controlPlaneIp) === 0) {
    err("error: --control-plane-ip must be a valid IPv4 or IPv6 address");
    return 1;
  }

  const opts: HostBootstrapOptions = {
    appUser: input.appUser,
    ...(input.dbName !== undefined ? { dbName: input.dbName } : {}),
    ...(input.appBase !== undefined ? { appBase: input.appBase } : {}),
    ...(input.nodeMajor !== undefined ? { nodeMajor: input.nodeMajor } : {}),
    ...(input.pgMajor !== undefined ? { pgMajor: input.pgMajor } : {}),
    ...(input.execStart !== undefined ? { execStart: input.execStart } : {}),
    ...(input.tlsMode !== undefined ? { tlsMode: input.tlsMode } : {}),
    ...(input.appDbRole !== undefined ? { appDbRole: input.appDbRole } : {}),
    ...(input.seedOwnerLogin !== undefined ? { seedOwnerLogin: input.seedOwnerLogin } : {}),
    ...(app.mainListen === "cp-http80" && controlPlaneIp !== undefined
      ? { firewallOpts: { controlPlaneIp } }
      : {}),
  };

  out(buildHostBootstrapScript(app, opts));
  return 0;
}

// ---------------------------------------------------------------------------
// deploy
// ---------------------------------------------------------------------------

/** Injectable remote runner: run a script (passed on stdin) on the VM. */
export type RemoteScriptRunner = (
  vm: VmRecord,
  script: string,
) => Promise<SpawnResult>;

/** Injectable git-ref resolver (`gh api` in prod). Returns a full SHA. */
export type RefResolver = (repo: string, ref: string) => Promise<string>;

export interface AppDeployDeps {
  /** Run the deploy script remotely over one SSH connection (stdin). */
  remote: RemoteScriptRunner;
  /** Resolve a ref → SHA (only used when --ref is given). */
  resolveRef: RefResolver;
  /** Injected fetch for the CI gate. */
  fetch: typeof fetch;
  /** Clock for lastDeployAt timestamps. */
  now: () => Date;
  /** Env override for token lookup (tests). */
  env?: Record<string, string | undefined>;
  /** Verify that a release commit is reachable from the configured main branch. */
  isCommitOnBranch?: CommitOnBranchVerifier;
  /**
   * Returns the samohost generator SHA to stamp on successful deploy.
   * Production default: reads ~/samohost-trigger HEAD (the canonical trigger
   * checkout that is always reset to origin/main before each deploy cycle).
   * Tests inject a literal string so they run offline.
   * Phase 1 of the "never silently lose an update" fix.
   */
  resolveGeneratorSha?: () => string;
}

export interface AppDeployReport {
  app: string;
  vm: string;
  sha: string;
  ci?: CiStatus;
  outcome: DeployOutcome;
  exitCode: number;
}

const SHA_RE = /^[0-9a-f]{7,40}$/i;

export async function runAppDeploy(
  input: AppDeployInput,
  opts: { json: boolean },
  vmStore: StateStore,
  appStore: AppStore,
  deps: AppDeployDeps,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const vm = findVm(vmStore, input.vm);
  if (vm === undefined) {
    err(`error: VM not found in state: ${input.vm}`);
    return 1;
  }
  const app = appStore.get(vm.id, input.app);
  if (app === undefined) {
    err(`error: app not found on vm ${vm.name}: ${input.app}`);
    return 1;
  }
  if (app.releaseTagPattern !== undefined) {
    if (app.releaseTagFormat !== "date" || !isCanonicalReleaseCiWorkflow(app.releaseCiWorkflow)) {
      err(
        "error: release-channel app is missing releaseTagFormat='date' or canonical " +
        `releaseCiWorkflow='${CANONICAL_RELEASE_CI_WORKFLOW}'`,
      );
      return 1;
    }
    if (input.releaseTag === undefined) {
      err("error: release-channel apps cannot be deployed manually by SHA/ref/branch; cut a reviewed release tag");
      return 1;
    }
    if (!isDateReleaseTag(input.releaseTag)) {
      err(`error: invalid dated release tag: ${input.releaseTag}`);
      return 1;
    }
    if (!tagGlobToRegExp(app.releaseTagPattern).test(input.releaseTag)) {
      err(`error: release tag ${input.releaseTag} does not match ${app.releaseTagPattern}`);
      return 1;
    }
    if (input.skipCiGate) {
      err("error: --skip-ci-gate is forbidden for release-channel apps");
      return 1;
    }
  } else if (input.releaseTag !== undefined) {
    err("error: internal releaseTag proof is invalid for a branch-channel app");
    return 1;
  }

  // ---- resolve the target SHA --------------------------------------------
  let sha: string;
  if (input.sha !== undefined) {
    // Git prints lowercase hex; the deploy script accepts lowercase only.
    sha = input.sha.toLowerCase();
  } else {
    const ref = input.ref ?? app.branch;
    try {
      sha = (await deps.resolveRef(app.repo, ref)).trim();
    } catch (e) {
      err(
        `error: failed to resolve ref ${ref} for ${app.repo}: ` +
          `${e instanceof Error ? e.message : String(e)}`,
      );
      return 1;
    }
    if (!SHA_RE.test(sha)) {
      err(`error: resolved ref ${ref} to an invalid sha: ${sha}`);
      return 1;
    }
  }

  // A caller-provided `releaseTag` is not authority by itself. Re-resolve the
  // immutable tag and prove that it names this exact SHA on the configured main
  // branch before any CI or SSH side effect. This keeps the public app-deploy
  // path from forging a tag proof around an arbitrary SHA.
  if (input.releaseTag !== undefined) {
    let taggedSha: string;
    try {
      taggedSha = (await deps.resolveRef(app.repo, input.releaseTag)).trim();
    } catch (e) {
      err(
        `error: failed to verify release tag ${input.releaseTag}: ` +
          `${e instanceof Error ? e.message : String(e)}`,
      );
      return 1;
    }
    if (!SHA_RE.test(taggedSha) || taggedSha !== sha) {
      err(`error: release tag ${input.releaseTag} does not resolve to requested sha ${sha}`);
      return 1;
    }
    if (deps.isCommitOnBranch === undefined) {
      err("error: release ancestry verifier is unavailable; refusing deployment");
      return 1;
    }
    let onMain = false;
    try {
      onMain = await deps.isCommitOnBranch(app.repo, sha, app.branch);
    } catch {
      onMain = false;
    }
    if (!onMain) {
      err(`error: release sha ${sha} is not an ancestor of ${app.branch}`);
      return 1;
    }
  }

  // ---- known-bad-SHA guard (samohost state, not env file) ----------------
  // Escape hatches (issue #2): a rollback caused by a deploy-tooling defect
  // (e.g. a misconfigured RLS probe) brands a perfectly good SHA known-bad and
  // wedges every redeploy. `app clear-failed` removes the record; --force
  // bypasses the guard for one deploy, loudly.
  if (app.failedSha !== undefined && app.failedSha === sha) {
    if (input.force === true) {
      err(
        `WARNING: --force given — BYPASSING the known-bad-SHA guard: ${sha} ` +
          `matches this app's recorded failedSha (a prior deploy of this exact ` +
          `SHA failed and was rolled back). Proceeding anyway.`,
      );
    } else {
      err(
        `error: ${sha} matches this app's recorded failedSha — a prior deploy of ` +
          `this exact SHA failed and was rolled back. Refusing to redeploy a ` +
          `known-bad commit. Push a fix, run ` +
          `\`samohost app clear-failed ${input.vm} ${input.app}\` if the failure ` +
          `was a tooling defect (e.g. a false rollback), or rerun with --force.`,
      );
      return 1;
    }
  }

  // ---- CI-green gate ------------------------------------------------------
  let ci: CiStatus | undefined;
  if (!input.skipCiGate) {
    ci = await checkCiGreen(app.repo, sha, {
      fetch: deps.fetch,
      ...(deps.env !== undefined ? { env: deps.env } : {}),
    }, app.releaseTagPattern !== undefined ? app.releaseCiWorkflow : undefined);
    if (ci === "failure") {
      err(
        `error: CI gate refused ${sha}: GitHub Actions reports a failed/cancelled ` +
          `run. Never deploying red. (Override with --skip-ci-gate at your own risk.)`,
      );
      return 1;
    }
    if (ci === "pending" || ci === "none") {
      err(
        `error: CI gate is not green for ${sha} (status=${ci}). The run is still ` +
          `in flight or not found. Wait for CI to finish, then retry. ` +
          `(Override with --skip-ci-gate.)`,
      );
      return 1;
    }
  }

  // ---- build + push the script over ONE connection -----------------------
  const script = buildDeployScript(app, {
    sha,
    ...(input.releaseTag !== undefined ? { tag: input.releaseTag } : {}),
  });
  let result: SpawnResult;
  try {
    result = await deps.remote(
      app.appUser !== undefined ? { ...vm, sshUser: app.appUser } : vm,
      script,
    );
  } catch (e) {
    err(`error: remote deploy connection failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }

  const combined = result.stdout + "\n" + result.stderr;
  const { events, outcome } = parseDeployOutcome(combined);

  // ---- update bookkeeping -------------------------------------------------
  const stamped = deps.now().toISOString();
  const updated: AppRecord = { ...app, lastDeployAt: stamped };
  if (outcome === "deployed") {
    updated.deployedSha = sha;
    // A successful deploy supersedes any prior bad-SHA guard for this app.
    delete updated.failedSha;
    // Phase 1: stamp the generator SHA so staleness is queryable.
    // resolveGeneratorSha is optional — absent in older callers (no-crash).
    if (deps.resolveGeneratorSha !== undefined) {
      try {
        updated.generatorSha = deps.resolveGeneratorSha();
      } catch {
        // Non-fatal: best-effort; staleness check will treat missing as stale.
      }
    }
  } else if (
    outcome === "stopped" ||
    ((outcome === "rolled-back" || outcome === "rollback-failed") && rollbackRecordsFailedSha(events))
  ) {
    // A rollback after a failed install or build does not record the commit:
    // the next trigger cycle deploys it again (src/app/parse.ts). A stopped
    // service follows a failure after the release switch, and records it.
    updated.failedSha = sha;
    // deployedSha is intentionally NOT advanced on failure.
    // generatorSha is intentionally NOT written on failure.
  }
  // 'incomplete' leaves deployedSha/failedSha/generatorSha unchanged (state unknown).
  appStore.upsert(updated);

  const exitCode = outcome === "deployed" ? 0 : 1;
  const report: AppDeployReport = {
    app: app.name,
    vm: vm.name,
    sha,
    ...(ci !== undefined ? { ci } : {}),
    outcome,
    exitCode,
  };

  if (opts.json) {
    out(JSON.stringify(report, null, 2));
  } else {
    out(`deploy ${app.name}@${sha.slice(0, 12)} on ${vm.name}: ${outcome}`);
    if (outcome !== "deployed") {
      err(`deploy did not succeed (outcome=${outcome}); see remote output above`);
    }
  }
  return exitCode;
}

// ---------------------------------------------------------------------------
// settings (src/app/settings.ts)
// ---------------------------------------------------------------------------

export interface AppSettingsInput {
  vm: string;
  app: string;
  op: SettingsOp;
  /** stdin: NAME=value lines (set) or NAME lines (unset); empty for list. */
  payload: string;
  noRestart: boolean;
}

export interface AppSettingsDeps {
  /** Run the settings script remotely over one SSH connection (stdin). */
  remote: RemoteScriptRunner;
}

/** The `--json` report: names only, never values. */
export interface AppSettingsReport {
  app: string;
  vm: string;
  op: SettingsOp;
  names: string[];
  changed: number;
  restarted: boolean;
  health: "ok" | "skipped";
}

/** Last value of a `SAMOHOST_SETTINGS_<key>=` line of the remote stdout. */
function settingsMarker(stdout: string, key: string): string | undefined {
  const prefix = `SAMOHOST_SETTINGS_${key}=`;
  let found: string | undefined;
  for (const line of stdout.split("\n")) {
    if (line.startsWith(prefix)) found = line.slice(prefix.length).trim();
  }
  return found;
}

/**
 * `samohost app settings set|unset|list <vm> <app>`: write, remove or list
 * the SAMO_* settings in the app's samo.env, restart the app and check its
 * health (set and unset, unless --no-restart); restore the previous file when
 * the app is not healthy.
 *
 * Exit codes: 0 ok; 1 lookup; 2 usage or input; 3 the app has no settings
 * steps (not bootstrapped again yet, or legacy layout); 4 not healthy after
 * the change, previous file restored, app healthy again; 5 SSH or remote
 * failure; 6 not healthy after the change and the app is DOWN now.
 */
export async function runAppSettings(
  input: AppSettingsInput,
  opts: { json: boolean },
  vmStore: StateStore,
  appStore: AppStore,
  deps: AppSettingsDeps,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  if (input.vm.includes("=") || input.app.includes("=")) {
    err("error: settings are read from stdin, never from arguments");
    return 2;
  }
  const vm = findVm(vmStore, input.vm);
  if (vm === undefined) {
    err(`error: VM not found in state: ${input.vm}`);
    return 1;
  }
  const app = appStore.get(vm.id, input.app);
  if (app === undefined) {
    err(`error: app not found on vm ${vm.name}: ${input.app}`);
    return 1;
  }
  if (app.kind === "static") {
    err("error: settings are for node apps only");
    return 1;
  }
  if (app.appUser === undefined) {
    // The settings sudo rules belong to the deploy user; without one in the
    // state there is nobody to connect as.
    err(`error: ${app.name} on ${vm.name} has no deploy user in the state; settings need an app bootstrapped in the split layout`);
    return 3;
  }

  let entries: Array<[string, string]> = [];
  let names: string[] = [];
  if (input.op === "set") {
    const parsed = parseSettingsInput(input.payload);
    if (!parsed.ok) {
      err(`error: ${parsed.error}`);
      return 2;
    }
    entries = parsed.entries;
  } else if (input.op === "unset") {
    const parsed = parseSettingNames(input.payload);
    if (!parsed.ok) {
      err(`error: ${parsed.error}`);
      return 2;
    }
    names = parsed.names;
  }
  // Every text that comes back from the server is passed on with the values
  // replaced, in case a remote tool echoes one.
  const redact = (text: string): string => redactSettingValues(text, entries.map(([, value]) => value));

  const restart = input.op !== "list" && !input.noRestart;
  const script = buildSettingsRemoteScript(app, input.op, settingsPayload(input.op, entries, names), { restart });
  let result: SpawnResult;
  try {
    // The deploy user: the four settings sudo rules are its rules.
    result = await deps.remote({ ...vm, sshUser: app.appUser }, script);
  } catch (e) {
    err(redact(`error: remote settings connection failed: ${e instanceof Error ? e.message : String(e)}`));
    return 5;
  }

  // Lines that are not our markers (warnings, the step's refusals) go to err.
  const passOn = [
    ...result.stdout.split("\n").filter((line) => !line.startsWith("SAMOHOST_SETTINGS_")),
    ...result.stderr.split("\n"),
  ].filter((line) => line.trim() !== "");
  for (const line of passOn) err(redact(line));

  const error = settingsMarker(result.stdout, "ERROR");
  if (error === "legacy") {
    err(`error: ${app.name} uses the old server layout; settings need the split layout`);
    return 3;
  }
  if (error === "not-prepared" || result.code === 3) {
    err(`error: ${app.name} on ${vm.name} has no settings steps yet; run 'samohost app bootstrap' for it again first`);
    return 3;
  }
  if (settingsMarker(result.stdout, "HEALTH") === "fail" || result.code === 4 || result.code === 6) {
    const restartFailed = settingsMarker(result.stdout, "RESTART_FAILED") === "1";
    const why = restartFailed ? "did not restart with the new settings" : "was not healthy with the new settings";
    // ROLLED_BACK=ok is printed only after the app answered 200 with the
    // restored file; the step never prints it with exit 6. A lost exit code
    // (the connection ended after the output) does not change that.
    if (result.code !== 6 && settingsMarker(result.stdout, "ROLLED_BACK") === "ok") {
      err(`error: ${app.name} on ${vm.name} ${why}; the previous settings were restored and the app is healthy again`);
      return 4;
    }
    // Every other outcome of a failed check: the app is down now.
    const unit = app.serviceUnit;
    err(
      `error: ${app.name} on ${vm.name} is DOWN; on the server run: ` +
        `sudo systemctl reset-failed ${unit}; sudo systemctl restart ${unit}; journalctl -u ${unit} -n 50`,
    );
    err(
      settingsMarker(result.stdout, "RESTORED") === "1"
        ? `error: it ${why}; the previous settings were restored, but the app did not become healthy with them`
        : `error: it ${why}; the previous settings could not be restored: samo.env still holds the new settings, samo.env.prev the previous ones`,
    );
    return 6;
  }
  const health = settingsMarker(result.stdout, "HEALTH");
  if (result.code !== 0 || (health !== "ok" && health !== "skipped")) {
    err(`error: settings ${input.op} failed on ${vm.name} (remote exit ${result.code})`);
    return 5;
  }

  const nowNames = settingsMarker(result.stdout, "NAMES") ?? "";
  const report: AppSettingsReport = {
    app: app.name,
    vm: vm.name,
    op: input.op,
    names: nowNames === "" ? [] : nowNames.split(","),
    changed: Number(settingsMarker(result.stdout, "CHANGED") ?? "0"),
    restarted: restart,
    health,
  };
  if (opts.json) {
    out(JSON.stringify(report));
  } else if (input.op === "list") {
    for (const name of report.names) out(name);
  } else {
    out(`settings ${input.op} for ${app.name} on ${vm.name}: ${report.changed} changed; names now: ${report.names.join(", ") || "(none)"}`);
    out(`health: ${health}`);
  }
  return 0;
}

export function defaultAppSettingsDeps(): AppSettingsDeps {
  return { remote: defaultRemoteScriptRunner() };
}

// ---------------------------------------------------------------------------
// Production dependency wiring (not exercised by unit tests)
// ---------------------------------------------------------------------------

/** Stage the deploy script from stdin, then execute it over the pinned runner. */
function defaultRemoteScriptRunner(): RemoteScriptRunner {
  const deps: RunDeps = {
    clock: () => Date.now(),
    knownHostsDir:
      process.env["SAMOHOST_KNOWN_HOSTS_DIR"] ?? defaultKnownHostsDir(),
    spawn: (file: string, args: string[]): Promise<SpawnResult> => {
      // The runner appends the remote command as the final argv element. The
      // command stages stdin before execution so build tools cannot consume
      // the unread tail of the deployment program.
      const res = spawnSync(file, args, {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
      return Promise.resolve({
        code: typeof res.status === "number" ? res.status : 255,
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? (res.error ? String(res.error.message) : ""),
      });
    },
  };
  return (vm, script) => {
    // Pipe the script to the runner via a stdin-injecting spawn wrapper.
    const piping: RunDeps = {
      ...deps,
      spawn: (file, args) => {
        const res = spawnSync(file, args, {
          encoding: "utf8",
          input: script,
          maxBuffer: 16 * 1024 * 1024,
        });
        return Promise.resolve({
          code: typeof res.status === "number" ? res.status : 255,
          stdout: res.stdout ?? "",
          stderr: res.stderr ?? (res.error ? String(res.error.message) : ""),
        });
      },
    };
    return runRemote(vm, REMOTE_STAGED_SCRIPT_COMMAND, piping);
  };
}

/** Resolve a ref → SHA via `gh api` (single short-lived process). */
function defaultRefResolver(): RefResolver {
  return (repo, ref) => {
    const res = spawnSync(
      "gh",
      ["api", `repos/${repo}/commits/${ref}`, "--jq", ".sha"],
      { encoding: "utf8", maxBuffer: 1024 * 1024 },
    );
    if (res.status !== 0) {
      const msg = (res.stderr || res.error?.message || "gh api failed").trim();
      return Promise.reject(new Error(msg));
    }
    return Promise.resolve((res.stdout ?? "").trim());
  };
}

// ---------------------------------------------------------------------------
// Release-tag production channel (issue #132 / SPEC-DELTA §8)
// ---------------------------------------------------------------------------

/** A resolved release tag: the tag name plus the COMMIT sha it points at. */
export interface TagRef {
  tag: string;
  sha: string;
}

/**
 * Resolve the LATEST release tag matching `pattern` for `repo` → its commit
 * sha, or `null` when no tag matches. NEVER falls back to a branch HEAD.
 * The same type is injected into the trigger as `resolveLatestTag`.
 */
export type LatestTagResolver = (
  repo: string,
  pattern: string,
  format?: "date",
) => Promise<TagRef | null>;

/** Prove that `sha` is an ancestor of (or identical to) `branch`. */
export type CommitOnBranchVerifier = (
  repo: string,
  sha: string,
  branch: string,
) => Promise<boolean>;

/**
 * Low-level GitHub IO for the tag resolver, split out so the selection logic
 * ({@link selectLatestTag}) and the deref/list orchestration are unit-tested
 * offline with a fake, while prod wires `gh api`.
 */
export interface GhTagIo {
  /** List every tag name in the repo (e.g. `gh api --paginate repos/<r>/tags`). */
  listTags: (repo: string) => Promise<string[]>;
  /**
   * Dereference a tag ref to its target COMMIT sha. `gh api
   * repos/<r>/commits/<ref>` resolves BOTH lightweight and annotated tags to
   * the underlying commit (an annotated tag's own object sha is NOT returned).
   */
  resolveCommitSha: (repo: string, ref: string) => Promise<string>;
}

/** Parsed semver components; `prerelease` empty ⇒ a final release. */
interface Semver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  raw: string;
}

/** Convert a shell-style glob (`*`, `?`, `[...]`) into an anchored RegExp. */
export function tagGlobToRegExp(glob: string): RegExp {
  let re = "^";
  let i = 0;
  while (i < glob.length) {
    const c = glob[i]!;
    if (c === "*") {
      re += ".*";
      i++;
    } else if (c === "?") {
      re += ".";
      i++;
    } else if (c === "[") {
      // Character class: copy through the matching ']'.
      let j = i + 1;
      let cls = "[";
      if (glob[j] === "!" || glob[j] === "^") {
        cls += "^";
        j++;
      }
      if (glob[j] === "]") {
        cls += "\\]";
        j++;
      }
      while (j < glob.length && glob[j] !== "]") {
        cls += glob[j] === "\\" ? "\\\\" : glob[j];
        j++;
      }
      if (j >= glob.length) {
        // Unterminated '[' → treat as a literal '['.
        re += "\\[";
        i++;
        continue;
      }
      re += cls + "]";
      i = j + 1;
    } else {
      re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i++;
    }
  }
  return new RegExp(re + "$");
}

/** Parse a (possibly `v`-prefixed) tag name into semver parts, or null. */
function parseSemver(name: string): Semver | null {
  const s = name.replace(/^v/, "");
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s);
  if (m === null) return null;
  return {
    major: Number(m[1]),
    minor: m[2] !== undefined ? Number(m[2]) : 0,
    patch: m[3] !== undefined ? Number(m[3]) : 0,
    prerelease: m[4] !== undefined ? m[4].split(".") : [],
    raw: name,
  };
}

/** Semver precedence (SemVer §11): negative if a < b, positive if a > b. */
function compareSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  const ap = a.prerelease;
  const bp = b.prerelease;
  // A final release outranks any prerelease of the same core version.
  if (ap.length === 0 && bp.length === 0) return 0;
  if (ap.length === 0) return 1;
  if (bp.length === 0) return -1;
  const n = Math.min(ap.length, bp.length);
  for (let i = 0; i < n; i++) {
    const x = ap[i]!;
    const y = bp[i]!;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
    } else if (xn) {
      return -1; // numeric identifiers rank lower than alphanumeric
    } else if (yn) {
      return 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return ap.length - bp.length;
}

/** Compare two tag names by semver precedence, or null if either is invalid. */
export function compareReleaseTags(a: string, b: string): number | null {
  const av = parseSemver(a);
  const bv = parseSemver(b);
  return av === null || bv === null ? null : compareSemver(av, bv);
}

/**
 * From `names`, keep those matching the glob `pattern` that parse as semver,
 * EXCLUDE prereleases unless the pattern opts in (a `-` OUTSIDE any `[...]`
 * class), and return
 * the greatest by semver precedence — or `null` if none qualify. Pure.
 */
export function selectLatestTag(
  names: string[],
  pattern: string,
  format?: "date",
): string | null {
  const re = tagGlobToRegExp(pattern);
  // Opt into prereleases only on a hyphen that is part of the glob's matching
  // intent — i.e. OUTSIDE any character class. A `-` inside e.g. `[0-9]` (as in
  // "v[0-9]*.[0-9]*.[0-9]*") must NOT enable prereleases for a prod deploy.
  const allowPrerelease = pattern.replace(/\[[^\]]*\]/g, "").includes("-");
  let best: Semver | null = null;
  for (const name of names) {
    if (!re.test(name)) continue;
    if (format === "date" && !isDateReleaseTag(name)) continue;
    const sv = parseSemver(name);
    if (sv === null) continue;
    if (!allowPrerelease && sv.prerelease.length > 0) continue;
    if (best === null || compareSemver(sv, best) > 0) best = sv;
  }
  return best === null ? null : best.raw;
}

/** Strict release tag shape: vYYYYMMDD.N with a real UTC calendar date. */
export function isDateReleaseTag(name: string): boolean {
  const match = /^v(\d{4})(\d{2})(\d{2})\.([1-9]\d*)$/.exec(name);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * Build a {@link LatestTagResolver} over an injected {@link GhTagIo}: list
 * tags, pick the latest matching semver ({@link selectLatestTag}), then deref
 * that tag to its commit sha. Returns null (no branch fallback) when nothing
 * matches.
 */
export function makeResolveLatestTag(io: GhTagIo): LatestTagResolver {
  return async (repo, pattern, format) => {
    const names = await io.listTags(repo);
    const latest = selectLatestTag(names, pattern, format);
    if (latest === null) return null;
    const sha = (await io.resolveCommitSha(repo, latest)).trim();
    return { tag: latest, sha };
  };
}

/** Prod {@link GhTagIo}: `gh api` (single short-lived process per call). */
function defaultGhTagIo(): GhTagIo {
  return {
    listTags: (repo) => {
      const res = spawnSync(
        "gh",
        ["api", "--paginate", `repos/${repo}/tags`, "--jq", ".[].name"],
        { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
      );
      if (res.status !== 0) {
        const msg = (res.stderr || res.error?.message || "gh api failed").trim();
        return Promise.reject(new Error(msg));
      }
      const names = (res.stdout ?? "")
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      return Promise.resolve(names);
    },
    // Reuses the SAME endpoint as defaultRefResolver: commits/<ref> resolves an
    // annotated tag to the target commit (not the tag object).
    resolveCommitSha: defaultRefResolver(),
  };
}

/** Resolve the latest matching release tag → commit sha via `gh api`. */
export function defaultResolveLatestTag(): LatestTagResolver {
  return makeResolveLatestTag(defaultGhTagIo());
}

/** GitHub-backed ancestry verifier. Any API/tooling error fails closed. */
export function defaultIsCommitOnBranch(): CommitOnBranchVerifier {
  return (repo, sha, branch) => {
    const res = spawnSync(
      "gh",
      ["api", `repos/${repo}/compare/${encodeURIComponent(sha)}...${encodeURIComponent(branch)}`, "--jq", ".status"],
      { encoding: "utf8", maxBuffer: 1024 * 1024 },
    );
    if (res.status !== 0) return Promise.resolve(false);
    const status = (res.stdout ?? "").trim();
    return Promise.resolve(status === "ahead" || status === "identical");
  };
}

/** Default production deploy deps. */
export function defaultAppDeployDeps(): AppDeployDeps {
  return {
    remote: defaultRemoteScriptRunner(),
    resolveRef: defaultRefResolver(),
    fetch: globalThis.fetch,
    now: () => new Date(),
    isCommitOnBranch: defaultIsCommitOnBranch(),
    resolveGeneratorSha: resolveProductionGeneratorSha,
  };
}

/** Construct the default app store (honors SAMOHOST_APPS). */
export function defaultAppStore(): AppStore {
  return new AppStore();
}

// ---------------------------------------------------------------------------
// heal
// ---------------------------------------------------------------------------

/**
 * Input for `app heal` — reconcile live Caddy artifacts to the current
 * generator WITHOUT a content redeploy. Dry-run by default; --apply to
 * actually write. Either --app <name> or --all selects which apps to heal.
 *
 * Phase 2 of the "never silently lose an update" fix.
 */
export interface AppHealInput {
  /** VM name or id to heal apps on. */
  vm: string;
  /** App name to heal (mutually exclusive with `all`). */
  app?: string;
  /** Heal ALL apps registered on the VM (mutually exclusive with `app`). */
  all?: boolean;
  /**
   * When false (default), print unified diffs of what would change but do NOT
   * write anything and do NOT call the remote runner. When true, write the
   * regenerated artifacts and trigger caddy reload + health probe.
   */
  apply: boolean;
}

/** Typed heal outcome, mirroring DeployOutcome for bookkeeping consistency. */
export type HealOutcome =
  | "healed"       // artifacts changed, caddy reloaded, health probe passed
  | "no-drift"     // all artifacts already identical to the regenerated versions
  | "drift-foreign" // one or more files lack the samohost provenance header — NOT healed
  | "rolled-back"   // health probe failed, backups restored
  | "rollback-failed" // health probe failed AND rollback itself failed
  | "incomplete";  // script did not emit a conclusive terminal marker

export interface AppHealReport {
  app: string;
  vm: string;
  outcome: HealOutcome;
  exitCode: number;
}

/** Injectable remote runner (same type as RemoteScriptRunner). */
export interface AppHealDeps {
  /** Run the heal script remotely over one SSH connection (stdin). */
  remote: RemoteScriptRunner;
  /** Clock for lastHealAt timestamps. */
  now: () => Date;
  /**
   * Returns the samohost generator SHA to stamp on successful heal.
   * Tests inject a literal string so they run offline.
   */
  resolveGeneratorSha?: () => string;
}

/** Parse the combined stdout+stderr of a heal script run into a HealOutcome. */
function parseHealOutcome(combined: string): HealOutcome {
  const hasForeignDrift = combined.includes("drift-foreign:");
  if (combined.includes(`<<<SAMOHOST_PHASE:no-drift:ok>>>`)) {
    return "no-drift";
  }
  if (combined.includes(`<<<SAMOHOST_PHASE:rollback:fail>>>`)) {
    return "rollback-failed";
  }
  if (combined.includes(`<<<SAMOHOST_PHASE:rollback:ok>>>`)) {
    return "rolled-back";
  }
  if (combined.includes(`<<<SAMOHOST_PHASE:heal:ok>>>`)) {
    // heal:ok can appear after drift-foreign (file preserved but not healed)
    if (hasForeignDrift) return "drift-foreign";
    return "healed";
  }
  return "incomplete";
}

/**
 * Run `samohost app heal` for a single app: build the config-heal script,
 * push it over SSH, parse the outcome, and update AppStore bookkeeping.
 *
 * DRY-RUN BY DEFAULT (apply=false): prints what would change without calling
 * the remote runner or mutating AppStore.
 */
export async function runAppHeal(
  input: AppHealInput,
  opts: { json: boolean },
  vmStore: StateStore,
  appStore: AppStore,
  deps: AppHealDeps,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const vm = findVm(vmStore, input.vm);
  if (vm === undefined) {
    err(`error: VM not found in state: ${input.vm}`);
    return 1;
  }

  // ---- Resolve target app(s) -----------------------------------------------
  let apps: AppRecord[];
  if (input.all === true) {
    apps = appStore.list().filter((a) => a.vmId === vm.id);
    if (apps.length === 0) {
      err(`error: no apps registered on vm ${vm.name}`);
      return 1;
    }
  } else if (input.app !== undefined) {
    const found = appStore.get(vm.id, input.app);
    if (found === undefined) {
      err(`error: app not found on vm ${vm.name}: ${input.app}`);
      return 1;
    }
    apps = [found];
  } else {
    err("error: app heal requires --app <name> or --all");
    return 1;
  }

  // ---- Validate all apps before starting any SSH ---------------------------
  for (const app of apps) {
    if (app.mainHost === undefined) {
      err(`error: app "${app.name}" has no mainHost — cannot regenerate Caddy vhost; set mainHost via app register`);
      return 1;
    }
  }

  // ---- Dry-run mode: print what would change WITHOUT SSH -------------------
  if (!input.apply) {
    out(`dry-run: would heal ${apps.length} app(s) on vm ${vm.name} — pass --apply to write changes`);
    for (const app of apps) {
      try {
        const script = buildConfigHealScript(app, vm.controlPlaneIp !== undefined ? { controlPlaneIp: vm.controlPlaneIp } : {});
        out(`[dry-run] heal script for ${app.name} (${script.split("\n").length} lines) — not executing`);
      } catch (e) {
        err(`error: cannot build heal script for ${app.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return 0;
  }

  // ---- Apply mode: run each app's heal script over SSH --------------------
  let anyFailure = false;

  for (const app of apps) {
    let script: string;
    try {
      script = buildConfigHealScript(app, vm.controlPlaneIp !== undefined ? { controlPlaneIp: vm.controlPlaneIp } : {});
    } catch (e) {
      err(`error: cannot build heal script for ${app.name}: ${e instanceof Error ? e.message : String(e)}`);
      anyFailure = true;
      continue;
    }

    let result: SpawnResult;
    try {
      // Mirror deploy fix #161/#164: SSH as app.appUser when set.
      result = await deps.remote(
        app.appUser !== undefined ? { ...vm, sshUser: app.appUser } : vm,
        script,
      );
    } catch (e) {
      err(`error: remote heal connection failed for ${app.name}: ${e instanceof Error ? e.message : String(e)}`);
      anyFailure = true;
      continue;
    }

    const combined = result.stdout + "\n" + result.stderr;
    const outcome = parseHealOutcome(combined);

    // Emit combined output for visibility (suppress in JSON mode — JSON report follows)
    if (!opts.json) {
      if (result.stdout.trim()) out(result.stdout);
      if (result.stderr.trim()) err(result.stderr);
    }

    // ---- Bookkeeping --------------------------------------------------------
    const stamped = deps.now().toISOString();
    const updated: AppRecord = { ...app };

    if (outcome === "healed" || outcome === "no-drift") {
      // Stamp generatorSha + lastHealAt on successful convergence.
      updated.lastHealAt = stamped;
      if (deps.resolveGeneratorSha !== undefined) {
        try {
          updated.generatorSha = deps.resolveGeneratorSha();
        } catch {
          // Non-fatal: best-effort.
        }
      }
    }
    // drift-foreign, rolled-back, rollback-failed, incomplete: do NOT stamp.

    appStore.upsert(updated);

    const exitCode = (outcome === "healed" || outcome === "no-drift" || outcome === "drift-foreign") ? 0 : 1;
    const report: AppHealReport = {
      app: app.name,
      vm: vm.name,
      outcome,
      exitCode,
    };

    if (opts.json) {
      out(JSON.stringify(report, null, 2));
    } else {
      out(`heal ${app.name} on ${vm.name}: ${outcome}`);
      if (exitCode !== 0) {
        err(`heal did not succeed (outcome=${outcome}); see remote output above`);
      }
    }

    if (exitCode !== 0) anyFailure = true;
  }

  return anyFailure ? 1 : 0;
}

/** Default heal deps for production. */
export function defaultAppHealDeps(): AppHealDeps {
  return {
    remote: defaultRemoteScriptRunner(),
    now: () => new Date(),
    resolveGeneratorSha: resolveProductionGeneratorSha,
  };
}
