/**
 * Settings of a node app: `samohost app settings set|unset|list`.
 *
 * The SAMO control server keeps per-app values named SAMO_* (for example
 * SAMO_APP_TOKEN, SAMO_PLATFORM_URL) in /opt/<app>/samo.env on the app's
 * server: root:root 600, loaded by the app unit (EnvironmentFile=), hidden
 * from the app process and from the build units (InaccessiblePaths=), never
 * written by bootstrap. Only the root-owned step script writes it
 * (src/app/build-steps.ts, steps settings-set, settings-unset,
 * settings-restore, settings-names), through four exact sudo rules of the
 * deploy user (src/app/bootstrap.ts §6).
 *
 * Values come only from stdin. They travel once, base64 in the remote script,
 * into the step's stdin; no value is put in argv, printed or logged. The step
 * checks the same rules again on the server.
 */

import type { AppRecord } from "../types.ts";
import { buildStepScriptPath, SETTINGS_RESTART_HEADER } from "./build-steps.ts";

export { SETTINGS_HEALTH_WAIT_SEC } from "./build-steps.ts";

export const SETTING_NAME = /^SAMO_[A-Z0-9_]{1,60}$/;
/** No spaces, quotes, backslash, $, # or newline: no quoting in an EnvironmentFile. */
export const SETTING_VALUE = /^[A-Za-z0-9._~+\/=:@,-]{1,4096}$/;
export const MAX_SETTINGS_INPUT_BYTES = 16384;
export const MAX_SETTINGS = 32;
/**
 * SAMO_* names that samohost itself writes for an app: release.env
 * (SAMO_RELEASE_TAG, SAMO_RELEASE_SHA, by the deploy) and a preview's .env
 * (SAMO_ENV=preview, SAMO_BRANCH, by `env create`). samo.env is loaded after
 * release.env, so a setting with one of these names would replace them.
 */
export const RESERVED_SETTING_PREFIX = "SAMO_RELEASE_";
export const RESERVED_SETTING_NAMES: readonly string[] = ["SAMO_ENV", "SAMO_BRANCH"];

/** Why a name cannot be a setting, or undefined when it can. */
function reservedSettingError(n: number, name: string): string | undefined {
  if (name.startsWith(RESERVED_SETTING_PREFIX)) {
    return `line ${n}: ${name} is reserved for the release steps (release.env)`;
  }
  if (RESERVED_SETTING_NAMES.includes(name)) {
    return `line ${n}: ${name} is reserved for preview environments`;
  }
  return undefined;
}

export type SettingsOp = "set" | "unset" | "list";

export type SettingsParse =
  | { ok: true; entries: Array<[string, string]> }
  | { ok: false; error: string };

export type SettingNamesParse =
  | { ok: true; names: string[] }
  | { ok: false; error: string };

/** The step of the root-owned step script that an operation runs. */
export function settingsStepOf(op: SettingsOp): "settings-set" | "settings-unset" | "settings-names" {
  if (op === "set") return "settings-set";
  if (op === "unset") return "settings-unset";
  return "settings-names";
}

/** Lines of the input with their 1-based numbers; a CR before the newline is dropped. */
function numberedLines(text: string): Array<[number, string]> {
  return text.split("\n").map((line, index) => [index + 1, line.endsWith("\r") ? line.slice(0, -1) : line]);
}

/** NAME=value lines (for `set`). Errors name the line and the NAME, never the value. */
export function parseSettingsInput(text: string): SettingsParse {
  if (Buffer.byteLength(text, "utf8") > MAX_SETTINGS_INPUT_BYTES) {
    return { ok: false, error: `input is larger than ${MAX_SETTINGS_INPUT_BYTES} bytes` };
  }
  const entries: Array<[string, string]> = [];
  for (const [n, line] of numberedLines(text)) {
    if (line === "") continue;
    const equal = line.indexOf("=");
    if (equal < 0) return { ok: false, error: `line ${n}: expected NAME=value` };
    const name = line.slice(0, equal);
    const value = line.slice(equal + 1);
    if (!SETTING_NAME.test(name)) return { ok: false, error: `line ${n}: name must match SAMO_[A-Z0-9_]` };
    const reserved = reservedSettingError(n, name);
    if (reserved !== undefined) return { ok: false, error: reserved };
    if (!SETTING_VALUE.test(value)) {
      return { ok: false, error: `line ${n}: value of ${name} has a character that is not allowed or is longer than 4096` };
    }
    if (entries.some(([seen]) => seen === name)) return { ok: false, error: `line ${n}: ${name} appears twice` };
    if (entries.length === MAX_SETTINGS) return { ok: false, error: `more than ${MAX_SETTINGS} settings` };
    entries.push([name, value]);
  }
  if (entries.length === 0) return { ok: false, error: "no settings given" };
  return { ok: true, entries };
}

/** NAME lines (for `unset`). */
export function parseSettingNames(text: string): SettingNamesParse {
  if (Buffer.byteLength(text, "utf8") > MAX_SETTINGS_INPUT_BYTES) {
    return { ok: false, error: `input is larger than ${MAX_SETTINGS_INPUT_BYTES} bytes` };
  }
  const names: string[] = [];
  for (const [n, line] of numberedLines(text)) {
    if (line === "") continue;
    if (!SETTING_NAME.test(line)) return { ok: false, error: `line ${n}: name must match SAMO_[A-Z0-9_]` };
    const reserved = reservedSettingError(n, line);
    if (reserved !== undefined) return { ok: false, error: reserved };
    if (names.includes(line)) return { ok: false, error: `line ${n}: ${line} appears twice` };
    if (names.length === MAX_SETTINGS) return { ok: false, error: `more than ${MAX_SETTINGS} settings` };
    names.push(line);
  }
  if (names.length === 0) return { ok: false, error: "no settings given" };
  return { ok: true, names };
}

function sq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The script that `runAppSettings` runs on the server as the deploy user (on
 * stdin, staged by REMOTE_STAGED_SCRIPT_COMMAND). `payload` is the checked
 * input: NAME=value lines for set, NAME lines for unset, empty for list.
 *
 * With a restart, the step itself restarts the app, waits for its health and
 * restores the previous file, while it holds the app's lock; this script only
 * passes its output on when it has finished.
 *
 * Exit codes: 0 done; 3 the app has no settings steps (bootstrap again, or a
 * legacy-layout app); 4 the app was not healthy after the restart, the
 * previous file was restored and the app is healthy with it; 5 the step
 * refused or failed; 6 the app was not healthy after the restart and is down
 * now (previous file restored or not: the RESTORED marker says which).
 */
export function buildSettingsRemoteScript(
  app: AppRecord,
  op: SettingsOp,
  payload: string,
  opts: { restart: boolean },
): string {
  const step = settingsStepOf(op);
  const lines = [
    "#!/usr/bin/env bash",
    `# samohost app settings ${op} for app '${app.name}' (src/app/settings.ts).`,
    "# Names and values are only in P (base64) and reach only the step's stdin;",
    "# nothing here prints P or what it holds.",
    "set +x",
    "set -euo pipefail",
    "# The step changes the file, restarts the app, waits for its health and",
    "# restores the previous file as root under the app's lock. A dropped",
    "# connection must not stop this script while it waits for the step.",
    "trap '' HUP PIPE",
    `STEP=${sq(buildStepScriptPath(app.name))}`,
    `LAYOUT_MARKER=${sq(`/var/lib/samohost/db-layout/${app.name}`)}`,
    "",
    "# The settings steps and their sudo rules come with a bootstrap by a samohost",
    "# that has this command. An app in the legacy layout has no step script.",
    'if [[ ! -x "$STEP" ]]; then',
    '  if [[ "$(cat "$LAYOUT_MARKER" 2>/dev/null)" == split ]]; then',
    "    echo SAMOHOST_SETTINGS_ERROR=not-prepared",
    "  else",
    "    echo SAMOHOST_SETTINGS_ERROR=legacy",
    "  fi",
    "  exit 3",
    "fi",
    `if ! sudo -n -l "$STEP" ${step} >/dev/null 2>&1; then`,
    "  echo SAMOHOST_SETTINGS_ERROR=not-prepared",
    "  exit 3",
    "fi",
    "",
  ];
  if (op === "list") {
    lines.push(
      'if ! sudo -n "$STEP" settings-names </dev/null; then',
      "  exit 5",
      "fi",
      "echo SAMOHOST_SETTINGS_HEALTH=skipped",
      "",
    );
    return lines.join("\n");
  }
  // With a restart, the first line asks the step to restart the app and wait
  // for its health, and to restore the previous file when the app is not
  // healthy: the step does all of it as root while it holds the app's lock.
  const body = opts.restart ? `${SETTINGS_RESTART_HEADER}\n${payload}` : payload;
  lines.push(
    `P=${sq(Buffer.from(body, "utf8").toString("base64"))}`,
    "# The step's output is kept here and printed when the step has finished, so",
    "# the step never writes to a connection that may be gone.",
    `if out="$(printf '%s' "$P" | base64 -d | sudo -n "$STEP" ${step} 2>&1)"; then`,
    "  rc=0",
    "else",
    "  rc=$?",
    "fi",
    "printf '%s\\n' \"$out\"",
    'if [[ "$rc" == 0 || "$rc" == 4 || "$rc" == 6 ]]; then',
    '  exit "$rc"',
    "fi",
    "exit 5",
    "",
  );
  return lines.join("\n");
}

/** The payload of the remote script: the checked lines, one per setting. */
export function settingsPayload(op: SettingsOp, entries: Array<[string, string]>, names: string[]): string {
  if (op === "set") return entries.map(([name, value]) => `${name}=${value}\n`).join("");
  if (op === "unset") return names.map((name) => `${name}\n`).join("");
  return "";
}

/**
 * Replace every value with `<redacted>` (longest first, so a value that
 * contains another is replaced whole). For remote text that is passed on.
 */
export function redactSettingValues(text: string, values: string[]): string {
  let out = text;
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    if (value !== "") out = out.split(value).join("<redacted>");
  }
  return out;
}
