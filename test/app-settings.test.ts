/**
 * `samohost app settings set|unset|list <vm> <app>` (src/app/settings.ts,
 * src/commands/app.ts runAppSettings): the input rules, the remote script
 * (run under bash with stubs for sudo, curl and sleep) and the CLI flow with a
 * fake remote runner. The step script's settings steps are tested in
 * build-steps.test.ts; the unit and sudo rules in runtime-user-hardening.test.ts.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_SETTINGS,
  MAX_SETTINGS_INPUT_BYTES,
  SETTING_NAME,
  SETTING_VALUE,
  buildSettingsRemoteScript,
  parseSettingNames,
  parseSettingsInput,
  redactSettingValues,
} from "../src/app/settings.ts";
import { SETTINGS_RESTART_HEADER } from "../src/app/build-steps.ts";
import { splitLayoutPathError } from "../src/app/db-layout.ts";
import { runAppSettings, type AppSettingsInput, type RemoteScriptRunner } from "../src/commands/app.ts";
import type { AppRecord, VmRecord } from "../src/types.ts";

const SECRET = "abc123";

const APP: AppRecord = {
  id: "app-1",
  vmId: "vm-1",
  name: "notes-a",
  repo: "example/notes",
  branch: "main",
  appDir: "/opt/notes-a/app",
  buildCmd: "npm run build",
  healthUrl: "http://127.0.0.1:3000/healthz",
  serviceUnit: "notes-a",
  envFile: "/opt/notes-a/staging.env",
  appUser: "notes-a",
};

const VM = { id: "vm-1", name: "vm-a", sshUser: "operator" } as unknown as VmRecord;

const VALUE_ERROR = (n: number, name: string) =>
  `line ${n}: value of ${name} has a character that is not allowed or is longer than 4096`;

// ---------------------------------------------------------------------------
// Input rules
// ---------------------------------------------------------------------------

describe("settings input (parseSettingsInput, parseSettingNames)", () => {
  test("the exported rules and limits", () => {
    expect(SETTING_NAME.source).toBe("^SAMO_[A-Z0-9_]{1,60}$");
    expect(SETTING_VALUE.source).toBe("^[A-Za-z0-9._~+\\/=:@,-]{1,4096}$");
    expect(MAX_SETTINGS_INPUT_BYTES).toBe(16384);
    expect(MAX_SETTINGS).toBe(32);
  });

  test("each error text, exactly", () => {
    expect(parseSettingsInput("x".repeat(16385))).toEqual({ ok: false, error: "input is larger than 16384 bytes" });
    expect(parseSettingsInput("SAMO_A=1\nSAMO_B\n")).toEqual({ ok: false, error: "line 2: expected NAME=value" });
    expect(parseSettingsInput("samo_a=x\n")).toEqual({ ok: false, error: "line 1: name must match SAMO_[A-Z0-9_]" });
    expect(parseSettingsInput("OTHER=x\n")).toEqual({ ok: false, error: "line 1: name must match SAMO_[A-Z0-9_]" });
    expect(parseSettingsInput("SAMO_A=x y\n")).toEqual({ ok: false, error: VALUE_ERROR(1, "SAMO_A") });
    expect(parseSettingsInput("SAMO_A=x\n\nSAMO_A=y\n")).toEqual({ ok: false, error: "line 3: SAMO_A appears twice" });
    expect(parseSettingsInput("\n\r\n")).toEqual({ ok: false, error: "no settings given" });
    expect(parseSettingsInput(Array.from({ length: 33 }, (_, i) => `SAMO_${i}=x`).join("\n"))).toEqual({
      ok: false,
      error: "more than 32 settings",
    });
  });

  test("CRLF accepted, empty lines skipped, a final empty line accepted", () => {
    expect(parseSettingsInput("\r\nSAMO_A=one\r\n\nSAMO_B=two\n")).toEqual({
      ok: true,
      entries: [["SAMO_A", "one"], ["SAMO_B", "two"]],
    });
    expect(parseSettingNames("\r\nSAMO_A\n\nSAMO_B\r\n")).toEqual({ ok: true, names: ["SAMO_A", "SAMO_B"] });
  });

  test("a 4096-character value is accepted, 4097 refused", () => {
    expect(parseSettingsInput(`SAMO_A=${"x".repeat(4096)}`).ok).toBe(true);
    expect(parseSettingsInput(`SAMO_A=${"x".repeat(4097)}`)).toEqual({ ok: false, error: VALUE_ERROR(1, "SAMO_A") });
  });

  test("refused values: space, quote, dollar, backslash, hash, empty; refused names", () => {
    for (const line of ["SAMO_A=x y", 'SAMO_A=x"y', "SAMO_A=a$b", "SAMO_A=a\\b", "SAMO_A=a#b", "SAMO_A=", "SAMO_A='x'"]) {
      expect(parseSettingsInput(line)).toEqual({ ok: false, error: VALUE_ERROR(1, "SAMO_A") });
    }
    for (const line of ["samo_a=x", "SAMO_=x", "SAMO_a=x", `SAMO_${"A".repeat(61)}=x`, "=x", " SAMO_A=x"]) {
      expect(parseSettingsInput(line)).toEqual({ ok: false, error: "line 1: name must match SAMO_[A-Z0-9_]" });
    }
  });

  test("a second line cannot be smuggled into a value (no newline survives the split)", () => {
    const res = parseSettingsInput("SAMO_X=1\nrm -rf /\n");
    expect(res).toEqual({ ok: false, error: "line 2: expected NAME=value" });
    expect(parseSettingsInput("SAMO_X=1;rm")).toEqual({ ok: false, error: VALUE_ERROR(1, "SAMO_X") });
    expect(parseSettingsInput("SAMO_X=1\rSAMO_Y=2")).toEqual({ ok: false, error: VALUE_ERROR(1, "SAMO_X") });
  });

  test("no error text carries a value", () => {
    for (const input of [`SAMO_A=${SECRET} x`, `SAMO_A=${SECRET}\nSAMO_A=${SECRET}`, `samo_a=${SECRET}`, `SAMO_A=${SECRET}"`]) {
      const res = parseSettingsInput(input);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).not.toContain(SECRET);
    }
  });

  test("unset: names only; the same errors", () => {
    expect(parseSettingNames("SAMO_A=1\n")).toEqual({ ok: false, error: "line 1: name must match SAMO_[A-Z0-9_]" });
    expect(parseSettingNames("SAMO_A\nSAMO_A\n")).toEqual({ ok: false, error: "line 2: SAMO_A appears twice" });
    expect(parseSettingNames("\n")).toEqual({ ok: false, error: "no settings given" });
    expect(parseSettingNames(Array.from({ length: 33 }, (_, i) => `SAMO_${i}`).join("\n"))).toEqual({
      ok: false,
      error: "more than 32 settings",
    });
  });

  test("reserved names are refused for set and unset; a similar name next to each is accepted", () => {
    const cases: Array<[refused: string, accepted: string, reason: string]> = [
      ["SAMO_RELEASE_TAG", "SAMO_RELEASE", "is reserved for the release steps (release.env)"],
      ["SAMO_RELEASE_SHA", "SAMO_RELEASES", "is reserved for the release steps (release.env)"],
      ["SAMO_RELEASE_X", "SAMO_X_RELEASE_TAG", "is reserved for the release steps (release.env)"],
      ["SAMO_ENV", "SAMO_ENV_NAME", "is reserved for preview environments"],
      ["SAMO_BRANCH", "SAMO_BRANCHES", "is reserved for preview environments"],
    ];
    for (const [refused, accepted, reason] of cases) {
      expect(parseSettingsInput(`SAMO_OK=1\n${refused}=${SECRET}\n`)).toEqual({ ok: false, error: `line 2: ${refused} ${reason}` });
      expect(parseSettingsInput(`SAMO_OK=1\n${accepted}=${SECRET}\n`)).toEqual({
        ok: true,
        entries: [["SAMO_OK", "1"], [accepted, SECRET]],
      });
      expect(parseSettingNames(`${refused}\n`)).toEqual({ ok: false, error: `line 1: ${refused} ${reason}` });
      expect(parseSettingNames(`${accepted}\n`)).toEqual({ ok: true, names: [accepted] });
    }
  });

  test("redaction replaces the longest value first", () => {
    expect(redactSettingValues("a abc123 abc", ["abc", "abc123"])).toBe("a <redacted> <redacted>");
    expect(redactSettingValues("nothing", [])).toBe("nothing");
  });
});

describe("db-layout: samo.env is a reserved name in the app base", () => {
  test("an env file or a checkout named samo.env, .next or .prev is refused", () => {
    for (const name of ["samo.env", "samo.env.next", "samo.env.prev"]) {
      expect(splitLayoutPathError("/opt/notes-a", `/opt/notes-a/${name}`, "/opt/notes-a/app")).toContain(
        "the new layout needs the env file directly in /opt/notes-a/",
      );
      expect(splitLayoutPathError("/opt/notes-a", "/opt/notes-a/staging.env", `/opt/notes-a/${name}`)).toContain(
        "the new layout needs the checkout to be a folder",
      );
    }
    expect(splitLayoutPathError("/opt/notes-a", "/opt/notes-a/staging.env", "/opt/notes-a/app")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Remote script
// ---------------------------------------------------------------------------

describe("settings remote script: text", () => {
  const script = buildSettingsRemoteScript(APP, "set", `SAMO_TEST_VALUE=${SECRET}\n`, { restart: true });
  const encoded = Buffer.from(`${SETTINGS_RESTART_HEADER}\nSAMO_TEST_VALUE=${SECRET}\n`).toString("base64");

  test("the payload is in it once, as base64 after the restart header; the plain value nowhere; no tracing", () => {
    expect(script.split(encoded).length - 1).toBe(1);
    expect(script).not.toContain(SECRET);
    expect(script).not.toContain("SAMO_TEST_VALUE");
    expect(script).not.toContain("set -x");
    expect(script).not.toMatch(/echo[^\n]*\$P\b/);
    // Values reach the step through a pipe only: no here-string or here-document.
    expect(script).not.toContain("<<");
  });

  test("every root call is sudo -n, to the exact step names; the script itself restarts nothing", () => {
    const code = script.split("\n").filter((l) => !l.trimStart().startsWith("#"));
    const sudo = code.filter((l) => /\bsudo\b/.test(l));
    expect(sudo.length).toBe(2);
    for (const line of sudo) expect(line).toMatch(/\bsudo -n /);
    expect(code.join("\n")).not.toMatch(/\bsudo(?! -n )/);
    expect(script).toContain('sudo -n -l "$STEP" settings-set');
    expect(script).toContain('| sudo -n "$STEP" settings-set 2>&1)"; then');
    expect(script).not.toContain("systemctl");
    expect(script).not.toContain("settings-restore");
    expect(script).not.toContain("curl");
    expect(script).toContain("STEP='/usr/local/lib/samohost/apps/notes-a/step'");
  });

  test("the hang-up trap comes before the step; the step's output is printed only after it has finished", () => {
    const lines = script.split("\n");
    const trap = lines.indexOf("trap '' HUP PIPE");
    const stepLine = lines.findIndex((l) => l.includes('sudo -n "$STEP" settings-set'));
    expect(trap).toBeGreaterThan(lines.indexOf("set -euo pipefail"));
    expect(trap).toBeLessThan(stepLine);
    expect(lines[stepLine]).toStartWith('if out="$(');
    const printed = lines.indexOf("printf '%s\\n' \"$out\"");
    expect(printed).toBeGreaterThan(stepLine);
    expect(lines.slice(stepLine, printed).filter((l) => /\becho\b|\bprintf\b/.test(l) && !l.includes("printf '%s' \"$P\""))).toEqual([]);
  });

  test("each op runs its own step; list sends no payload; --no-restart sends no restart header", () => {
    expect(buildSettingsRemoteScript(APP, "unset", "SAMO_A\n", { restart: true })).toContain('sudo -n "$STEP" settings-unset 2>&1');
    const list = buildSettingsRemoteScript(APP, "list", "", { restart: true });
    expect(list).toContain('sudo -n "$STEP" settings-names </dev/null');
    expect(list).not.toMatch(/^P=/m);
    expect(list).not.toContain("base64 -d");
    const noRestart = buildSettingsRemoteScript(APP, "set", "SAMO_A=1\n", { restart: false });
    expect(noRestart).toContain(`P='${Buffer.from("SAMO_A=1\n").toString("base64")}'`);
    const withRestart = buildSettingsRemoteScript(APP, "set", "SAMO_A=1\n", { restart: true });
    expect(withRestart).toContain(`P='${Buffer.from(`${SETTINGS_RESTART_HEADER}\nSAMO_A=1\n`).toString("base64")}'`);
  });

  test("bash -n accepts every variant", () => {
    for (const text of [
      script,
      buildSettingsRemoteScript(APP, "unset", "SAMO_A\n", { restart: false }),
      buildSettingsRemoteScript(APP, "list", "", { restart: true }),
    ]) {
      const res = spawnSync("bash", ["-n"], { input: text, encoding: "utf8" });
      expect(res.status, res.stderr).toBe(0);
    }
  });
});

/**
 * Run the remote script with stubs. `sudo` logs its arguments, keeps the
 * step's stdin, and answers from files: `deny-l` makes `sudo -l` refuse,
 * `step-fails` makes the step exit 65, `step-unhealthy` makes it report a
 * failed health check and a rollback (exit 4), as the step script does.
 */
function remoteSandbox() {
  const dir = mkdtempSync(join(tmpdir(), "samohost-settings-remote-"));
  const bin = join(dir, "bin");
  spawnSync("mkdir", ["-p", bin]);
  const log = join(dir, "sudo.log");
  const step = join(dir, "step");
  const marker = join(dir, "layout");
  const f = (name: string) => JSON.stringify(join(dir, name));
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("sudo", [
    `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
    'if [[ "$1" != -n ]]; then exit 1; fi',
    "shift",
    `if [[ "$1" == -l ]]; then if [[ -e ${f("deny-l")} ]]; then exit 1; fi; exit 0; fi`,
    'case "$2" in',
    `  settings-set|settings-unset) cat > ${f("step-stdin")}; if [[ -e ${f("step-fails")} ]]; then echo "samohost-settings: line 1 refused" >&2; exit 65; fi; echo SAMOHOST_SETTINGS_NAMES=SAMO_TEST_VALUE; echo SAMOHOST_SETTINGS_CHANGED=1;`,
    `    if ! head -1 ${f("step-stdin")} | grep -qx ${SETTINGS_RESTART_HEADER}; then echo SAMOHOST_SETTINGS_HEALTH=skipped; exit 0; fi`,
    `    if [[ -e ${f("step-down")} ]]; then echo SAMOHOST_SETTINGS_HEALTH=fail; echo SAMOHOST_SETTINGS_RESTART_FAILED=1; echo SAMOHOST_SETTINGS_RESTORED=1; echo SAMOHOST_SETTINGS_ROLLED_BACK=fail; exit 6; fi`,
    `    if [[ -e ${f("step-unhealthy")} ]]; then echo SAMOHOST_SETTINGS_HEALTH=fail; echo SAMOHOST_SETTINGS_RESTART_FAILED=0; echo SAMOHOST_SETTINGS_ROLLED_BACK=ok; exit 4; fi`,
    "    echo SAMOHOST_SETTINGS_HEALTH=ok ;;",
    `  settings-names) echo SAMOHOST_SETTINGS_NAMES=SAMO_A,SAMO_B ;;`,
    "esac",
    "exit 0",
  ].join("\n"));
  writeFileSync(step, "#!/bin/bash\n");
  chmodSync(step, 0o755);
  const run = (script: string) => {
    const text = script
      .replace("STEP='/usr/local/lib/samohost/apps/notes-a/step'", `STEP=${JSON.stringify(step)}`)
      .replace("LAYOUT_MARKER='/var/lib/samohost/db-layout/notes-a'", `LAYOUT_MARKER=${JSON.stringify(marker)}`);
    return spawnSync("bash", ["-c", text], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin` } });
  };
  const sudoCalls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return { dir, step, marker, run, sudoCalls, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("settings remote script: run with stubs", () => {
  const STEP_ARGS = (dir: string, name: string) => `-n ${join(dir, "step")} ${name}`;

  test("healthy: check, then one step call with the header and the payload on stdin; values never in argv", () => {
    const s = remoteSandbox();
    try {
      const payload = `SAMO_TEST_VALUE=${SECRET}\n`;
      const res = s.run(buildSettingsRemoteScript(APP, "set", payload, { restart: true }));
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toBe("SAMOHOST_SETTINGS_NAMES=SAMO_TEST_VALUE\nSAMOHOST_SETTINGS_CHANGED=1\nSAMOHOST_SETTINGS_HEALTH=ok\n");
      expect(readFileSync(join(s.dir, "step-stdin"), "utf8")).toBe(`${SETTINGS_RESTART_HEADER}\n${payload}`);
      expect(s.sudoCalls()).toEqual([`-n -l ${s.step} settings-set`, STEP_ARGS(s.dir, "settings-set")]);
      expect(s.sudoCalls().join("\n")).not.toContain(SECRET);
      expect(res.stdout + res.stderr).not.toContain(SECRET);
    } finally {
      s.cleanup();
    }
  });

  test("the step reports a failed health check and its rollback: exit 4, the markers passed on", () => {
    const s = remoteSandbox();
    try {
      writeFileSync(join(s.dir, "step-unhealthy"), "");
      const res = s.run(buildSettingsRemoteScript(APP, "unset", "SAMO_A\n", { restart: true }));
      expect(res.status).toBe(4);
      expect(res.stdout).toContain("SAMOHOST_SETTINGS_HEALTH=fail\n");
      expect(res.stdout).toContain("SAMOHOST_SETTINGS_ROLLED_BACK=ok\n");
      expect(s.sudoCalls()).toEqual([`-n -l ${s.step} settings-unset`, STEP_ARGS(s.dir, "settings-unset")]);
    } finally {
      s.cleanup();
    }
  });

  test("the step reports the app down (exit 6): exit 6, the markers passed on", () => {
    const s = remoteSandbox();
    try {
      writeFileSync(join(s.dir, "step-down"), "");
      const res = s.run(buildSettingsRemoteScript(APP, "set", "SAMO_A=1\n", { restart: true }));
      expect(res.status).toBe(6);
      expect(res.stdout).toContain("SAMOHOST_SETTINGS_RESTORED=1\nSAMOHOST_SETTINGS_ROLLED_BACK=fail\n");
    } finally {
      s.cleanup();
    }
  });

  test("the step refuses: exit 5, its message passed on", () => {
    const s = remoteSandbox();
    try {
      writeFileSync(join(s.dir, "step-fails"), "");
      const res = s.run(buildSettingsRemoteScript(APP, "set", "SAMO_A=1\n", { restart: true }));
      expect(res.status).toBe(5);
      expect(res.stdout).toContain("samohost-settings: line 1 refused");
    } finally {
      s.cleanup();
    }
  });

  test("not prepared: no settings rule (exit 3, step never run); no step script: split marker = not prepared, else legacy", () => {
    const s = remoteSandbox();
    try {
      writeFileSync(join(s.dir, "deny-l"), "");
      const denied = s.run(buildSettingsRemoteScript(APP, "set", "SAMO_A=1\n", { restart: true }));
      expect(denied.status).toBe(3);
      expect(denied.stdout).toBe("SAMOHOST_SETTINGS_ERROR=not-prepared\n");
      expect(s.sudoCalls()).toEqual([`-n -l ${s.step} settings-set`]);
      rmSync(s.step);
      const legacy = s.run(buildSettingsRemoteScript(APP, "set", "SAMO_A=1\n", { restart: true }));
      expect(legacy.status).toBe(3);
      expect(legacy.stdout).toBe("SAMOHOST_SETTINGS_ERROR=legacy\n");
      writeFileSync(s.marker, "split\n");
      const notPrepared = s.run(buildSettingsRemoteScript(APP, "list", "", { restart: true }));
      expect(notPrepared.status).toBe(3);
      expect(notPrepared.stdout).toBe("SAMOHOST_SETTINGS_ERROR=not-prepared\n");
    } finally {
      s.cleanup();
    }
  });

  test("--no-restart and list: no header sent, health skipped", () => {
    const s = remoteSandbox();
    try {
      const set = s.run(buildSettingsRemoteScript(APP, "set", "SAMO_A=1\n", { restart: false }));
      expect(set.status, set.stderr).toBe(0);
      expect(readFileSync(join(s.dir, "step-stdin"), "utf8")).toBe("SAMO_A=1\n");
      expect(set.stdout).toEndWith("SAMOHOST_SETTINGS_HEALTH=skipped\n");
      const list = s.run(buildSettingsRemoteScript(APP, "list", "", { restart: true }));
      expect(list.status, list.stderr).toBe(0);
      expect(list.stdout).toBe("SAMOHOST_SETTINGS_NAMES=SAMO_A,SAMO_B\nSAMOHOST_SETTINGS_HEALTH=skipped\n");
    } finally {
      s.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// runAppSettings with a fake remote runner
// ---------------------------------------------------------------------------

function stores(app: AppRecord = APP) {
  const vmStore = { list: () => [VM] };
  const appStore = { get: (vmId: string, name: string) => (vmId === app.vmId && name === app.name ? app : undefined) };
  return { vmStore: vmStore as never, appStore: appStore as never };
}

function fakeRemote(code: number, stdout: string, stderr = "") {
  const calls: Array<{ vm: VmRecord; script: string }> = [];
  const remote: RemoteScriptRunner = async (vm, script) => {
    calls.push({ vm, script });
    return { code, stdout, stderr };
  };
  return { remote, calls };
}

async function run(input: Partial<AppSettingsInput>, remote: RemoteScriptRunner, json = false, app: AppRecord = APP) {
  const out: string[] = [];
  const err: string[] = [];
  const { vmStore, appStore } = stores(app);
  const code = await runAppSettings(
    { vm: "vm-a", app: "notes-a", op: "set", payload: "", noRestart: false, ...input },
    { json },
    vmStore,
    appStore,
    { remote },
    (s) => out.push(s),
    (s) => err.push(s),
  );
  return { code, out, err };
}

const OK = "SAMOHOST_SETTINGS_NAMES=SAMO_PLATFORM_URL,SAMO_TEST_VALUE\nSAMOHOST_SETTINGS_CHANGED=2\nSAMOHOST_SETTINGS_HEALTH=ok\n";

describe("runAppSettings", () => {
  test("accepts exactly 16384 input bytes intact, but refuses 16385 without exposing a value", async () => {
    const first = [
      `SAMO_A=${"a".repeat(4096)}\n`,
      `SAMO_B=${"b".repeat(4096)}\n`,
      `SAMO_C=${"c".repeat(4096)}\n`,
    ].join("");
    const last = `SAMO_LAST=${"z".repeat(16384 - first.length - "SAMO_LAST=\n".length)}\n`;
    const atLimit = first + last;
    expect(Buffer.byteLength(atLimit, "utf8")).toBe(16384);

    const accepted = fakeRemote(0, OK);
    const acceptedResult = await run({ payload: atLimit }, accepted.remote);
    expect(acceptedResult.code).toBe(0);
    expect(accepted.calls).toHaveLength(1);
    const encoded = accepted.calls[0]!.script.match(/^P='([^']+)'$/m)?.[1];
    expect(encoded).toBeDefined();
    const body = Buffer.from(encoded!, "base64").toString("utf8");
    expect(body).toBe(`${SETTINGS_RESTART_HEADER}\n${atLimit}`);
    expect(body).toEndWith(last);

    const tooLargeValue = "private-value-" + "x".repeat(16385 - "SAMO_TOO_BIG=".length - "private-value-".length);
    const refused = await run({ payload: `SAMO_TOO_BIG=${tooLargeValue}` }, fakeRemote(0, OK).remote);
    expect(refused.code).toBe(2);
    expect(refused.err).toEqual(["error: input is larger than 16384 bytes"]);
    expect(refused.err.join("\n")).not.toContain(tooLargeValue);
  });

  test("--json shape is exact; names only", async () => {
    const r = fakeRemote(0, OK);
    const res = await run({ payload: `SAMO_TEST_VALUE=${SECRET}\nSAMO_PLATFORM_URL=https://example.org\n` }, r.remote, true);
    expect(res.code).toBe(0);
    expect(res.out).toEqual([
      '{"app":"notes-a","vm":"vm-a","op":"set","names":["SAMO_PLATFORM_URL","SAMO_TEST_VALUE"],"changed":2,"restarted":true,"health":"ok"}',
    ]);
    expect(res.err).toEqual([]);
  });

  test("connects as the deploy user and sends the checked lines, base64 only", async () => {
    const r = fakeRemote(0, OK);
    await run({ payload: `\r\nSAMO_TEST_VALUE=${SECRET}\r\n\n` }, r.remote);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.vm.sshUser).toBe("notes-a");
    expect(r.calls[0]!.script).toContain(Buffer.from(`${SETTINGS_RESTART_HEADER}\nSAMO_TEST_VALUE=${SECRET}\n`).toString("base64"));
    expect(r.calls[0]!.script).not.toContain(SECRET);
  });

  test("human output: the names, the change count and health: ok; list prints names only", async () => {
    const set = await run({ payload: "SAMO_A=1\n" }, fakeRemote(0, OK).remote);
    expect(set.out).toEqual([
      "settings set for notes-a on vm-a: 2 changed; names now: SAMO_PLATFORM_URL, SAMO_TEST_VALUE",
      "health: ok",
    ]);
    const list = await run({ op: "list" }, fakeRemote(0, "SAMOHOST_SETTINGS_NAMES=SAMO_A,SAMO_B\nSAMOHOST_SETTINGS_HEALTH=skipped\n").remote);
    expect(list.code).toBe(0);
    expect(list.out).toEqual(["SAMO_A", "SAMO_B"]);
  });

  test("a remote line that echoes a value is passed on as <redacted>; a value of 1 does not break the markers", async () => {
    const r = fakeRemote(0, `echo ${SECRET}\n${OK}`, `warning: ${SECRET} and 1\n`);
    const res = await run({ payload: `SAMO_TEST_VALUE=${SECRET}\nSAMO_FAIL_START=1\n` }, r.remote, true);
    expect(res.code).toBe(0);
    expect(res.err).toEqual(["echo <redacted>", "warning: <redacted> and <redacted>"]);
    expect(res.out.join("\n")).not.toContain(SECRET);
    expect(JSON.parse(res.out[0]!).changed).toBe(2);
  });

  test("an argument with = is refused (exit 2) before any lookup or connection", async () => {
    const r = fakeRemote(0, OK);
    const res = await run({ app: `SAMO_A=${SECRET}` }, r.remote);
    expect(res.code).toBe(2);
    expect(res.err).toEqual(["error: settings are read from stdin, never from arguments"]);
    expect(r.calls).toHaveLength(0);
  });

  test("lookups (exit 1) and a static app (exit 1)", async () => {
    const r = fakeRemote(0, OK);
    expect((await run({ vm: "vm-x" }, r.remote)).err).toEqual(["error: VM not found in state: vm-x"]);
    const noApp = await run({ app: "notes-b" }, r.remote);
    expect(noApp.code).toBe(1);
    expect(noApp.err).toEqual(["error: app not found on vm vm-a: notes-b"]);
    const stat = await run({ payload: "SAMO_A=1\n" }, r.remote, false, { ...APP, kind: "static" });
    expect(stat.code).toBe(1);
    expect(stat.err).toEqual(["error: settings are for node apps only"]);
    expect(r.calls).toHaveLength(0);
  });

  test("bad input: exit 2 with the parser's text and no value; nothing sent", async () => {
    const r = fakeRemote(0, OK);
    const res = await run({ payload: `SAMO_A=${SECRET} x\n` }, r.remote);
    expect(res.code).toBe(2);
    expect(res.err).toEqual([`error: ${VALUE_ERROR(1, "SAMO_A")}`]);
    const unset = await run({ op: "unset", payload: "SAMO_A=1\n" }, r.remote);
    expect(unset.code).toBe(2);
    const reserved = await run({ payload: `SAMO_RELEASE_SHA=${SECRET}\n` }, r.remote);
    expect(reserved.code).toBe(2);
    expect(reserved.err).toEqual(["error: line 1: SAMO_RELEASE_SHA is reserved for the release steps (release.env)"]);
    const reservedUnset = await run({ op: "unset", payload: "SAMO_ENV\n" }, r.remote);
    expect(reservedUnset.code).toBe(2);
    expect(reservedUnset.err).toEqual(["error: line 1: SAMO_ENV is reserved for preview environments"]);
    expect(r.calls).toHaveLength(0);
  });

  test("not prepared and legacy: exit 3 with the exact messages", async () => {
    const notPrepared = await run({ payload: "SAMO_A=1\n" }, fakeRemote(3, "SAMOHOST_SETTINGS_ERROR=not-prepared\n").remote);
    expect(notPrepared.code).toBe(3);
    expect(notPrepared.err).toEqual([
      "error: notes-a on vm-a has no settings steps yet; run 'samohost app bootstrap' for it again first",
    ]);
    const legacy = await run({ op: "list" }, fakeRemote(3, "SAMOHOST_SETTINGS_ERROR=legacy\n").remote);
    expect(legacy.code).toBe(3);
    expect(legacy.err).toEqual(["error: notes-a uses the old server layout; settings need the split layout"]);
  });

  test("health failed, restored and healthy again: exit 4; app down: exit 6 with DOWN and the commands first; no JSON", async () => {
    const stdout =
      "SAMOHOST_SETTINGS_NAMES=SAMO_FAIL_START\nSAMOHOST_SETTINGS_CHANGED=1\nSAMOHOST_SETTINGS_HEALTH=fail\n" +
      "SAMOHOST_SETTINGS_RESTART_FAILED=0\nSAMOHOST_SETTINGS_RESTORED=1\nSAMOHOST_SETTINGS_ROLLED_BACK=ok\n";
    const res = await run({ payload: "SAMO_FAIL_START=1\n" }, fakeRemote(4, stdout).remote, true);
    expect(res.code).toBe(4);
    expect(res.out).toEqual([]);
    expect(res.err).toEqual([
      "error: notes-a on vm-a was not healthy with the new settings; the previous settings were restored and the app is healthy again",
    ]);
    // The restart itself failed, then the restored file brought the app back.
    const restartFailed = await run(
      { payload: "SAMO_FAIL_START=1\n" },
      fakeRemote(4, stdout.replace("RESTART_FAILED=0", "RESTART_FAILED=1")).remote,
    );
    expect(restartFailed.code).toBe(4);
    expect(restartFailed.err).toEqual([
      "error: notes-a on vm-a did not restart with the new settings; the previous settings were restored and the app is healthy again",
    ]);
    const DOWN =
      "error: notes-a on vm-a is DOWN; on the server run: sudo systemctl reset-failed notes-a; sudo systemctl restart notes-a; journalctl -u notes-a -n 50";
    // Restored, but the app did not come back (step exit 6).
    const down = await run(
      { payload: "SAMO_FAIL_START=1\n" },
      fakeRemote(6, stdout.replace("RESTART_FAILED=0", "RESTART_FAILED=1").replace("ROLLED_BACK=ok", "ROLLED_BACK=fail")).remote,
      true,
    );
    expect(down.code).toBe(6);
    expect(down.out).toEqual([]);
    expect(down.err).toEqual([
      DOWN,
      "error: it did not restart with the new settings; the previous settings were restored, but the app did not become healthy with them",
    ]);
    // Not restored (step exit 6, RESTORED=0).
    const notRestored = await run(
      { payload: "SAMO_FAIL_START=1\n" },
      fakeRemote(6, stdout.replace("RESTORED=1", "RESTORED=0").replace("ROLLED_BACK=ok", "ROLLED_BACK=fail")).remote,
    );
    expect(notRestored.code).toBe(6);
    expect(notRestored.err).toEqual([
      DOWN,
      "error: it was not healthy with the new settings; the previous settings could not be restored: samo.env still holds the new settings, samo.env.prev the previous ones",
    ]);
    // The step's markers are complete with ROLLED_BACK=ok but its exit code was lost (ssh 255): exit 4.
    const lostCode = await run({ payload: "SAMO_FAIL_START=1\n" }, fakeRemote(255, stdout).remote);
    expect(lostCode.code).toBe(4);
    // Exit 4 without ROLLED_BACK=ok (marker fail or missing): the app is not known to be healthy, so DOWN.
    for (const text of [stdout.replace("ROLLED_BACK=ok", "ROLLED_BACK=fail"), stdout.replace("SAMOHOST_SETTINGS_ROLLED_BACK=ok\n", "")]) {
      const unsure = await run({ payload: "SAMO_FAIL_START=1\n" }, fakeRemote(4, text).remote);
      expect(unsure.code).toBe(6);
      expect(unsure.err[0]).toBe(DOWN);
    }
    // Only HEALTH=fail arrived (the connection ended before the rest): never reported as healthy.
    const lost = await run({ payload: "SAMO_FAIL_START=1\n" }, fakeRemote(255, stdout.split("SAMOHOST_SETTINGS_RESTART_FAILED")[0]!).remote);
    expect(lost.code).toBe(6);
    expect(lost.err[0]).toBe(DOWN);
  });

  test("an app without a deploy user in the state: exit 3 with its own message, nothing sent", async () => {
    const r = fakeRemote(0, OK);
    const { appUser: _drop, ...noUser } = APP;
    const res = await run({ payload: "SAMO_A=1\n" }, r.remote, false, noUser as AppRecord);
    expect(res.code).toBe(3);
    expect(res.err).toEqual([
      "error: notes-a on vm-a has no deploy user in the state; settings need an app bootstrapped in the split layout",
    ]);
    expect(r.calls).toHaveLength(0);
  });

  test("remote failure: exit 5, the remote text passed on redacted; a connection error is exit 5", async () => {
    const res = await run(
      { payload: `SAMO_A=${SECRET}\n` },
      fakeRemote(5, "", `ERROR: another step of app notes-a is running; try again when it has finished\nbad ${SECRET}\n`).remote,
    );
    expect(res.code).toBe(5);
    expect(res.err).toEqual([
      "ERROR: another step of app notes-a is running; try again when it has finished",
      "bad <redacted>",
      "error: settings set failed on vm-a (remote exit 5)",
    ]);
    const thrown = await run({ payload: "SAMO_A=1\n" }, async () => {
      throw new Error("ssh: connection refused");
    });
    expect(thrown.code).toBe(5);
    expect(thrown.err).toEqual(["error: remote settings connection failed: ssh: connection refused"]);
    // Exit 0 without a health line is not a success.
    expect((await run({ payload: "SAMO_A=1\n" }, fakeRemote(0, "SAMOHOST_SETTINGS_NAMES=SAMO_A\n").remote)).code).toBe(5);
  });
});
