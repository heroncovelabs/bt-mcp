/**
 * Pre-publish smoke test for the npm package.
 *
 * `verifyNpmPackage` inspects an in-memory snapshot of what `npm pack` would
 * publish (the parsed `package.json` plus every packed file) and reports:
 *   - `manifest`: a publishable `name` and `version`, and `private` not set.
 *   - `bin`: every command name is valid and points at a packed file.
 *   - `exports`: `main` and every `exports` target are `./`-relative and packed.
 *   - `files`: an explicit, non-empty allowlist whose entries all match a file.
 *   - `shebang`: every bin file starts with a `#!` node shebang and, when its
 *     mode is known, is executable.
 *   - `secrets`: no credential files (`.env`, `.npmrc`, keys, ...) and no
 *     credential-looking content are packed.
 *   - `read-only`: no install-time lifecycle scripts run code on consumers.
 *
 * The verifier is read-only itself: it never touches the filesystem and never
 * mutates the snapshot it is given. Uses only built-in globals.
 */

export type SmokeCheckName = "manifest" | "bin" | "exports" | "files" | "shebang" | "secrets" | "read-only";

export interface PackedFile {
  /** Path relative to the package root, using `/` separators. */
  path: string;
  /** Text content of the file. */
  content: string;
  /** POSIX file mode (e.g. `0o755`); the executable check is skipped when absent. */
  mode?: number;
}

export interface PackageSnapshot {
  /** Parsed `package.json`. */
  manifest: unknown;
  /** Every file the package would publish. */
  files: readonly PackedFile[];
}

export interface SmokeIssue {
  check: SmokeCheckName;
  message: string;
  /** Packed file the issue refers to, when there is one. */
  path?: string;
}

export interface SmokeReport {
  /** True when no issue was found. */
  ok: boolean;
  issues: SmokeIssue[];
}

/** Lifecycle scripts npm runs on the consumer's machine during `npm install`. */
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"] as const;

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const BIN_NAME = /^[A-Za-z0-9@][A-Za-z0-9._@/-]*$/;
const NODE_SHEBANG = /^#!(?:\/usr\/bin\/env (?:-S )?node\b|\/\S*\/node\b)/;

/** File names that must never ship, matched against the last path segment. */
const SECRET_FILE_NAMES: readonly { label: string; pattern: RegExp }[] = [
  { label: "dotenv file", pattern: /^\.env(?:\..+)?$/ },
  { label: "npm credentials file", pattern: /^\.npmrc$/ },
  { label: "private key file", pattern: /\.(?:pem|key|p12|pfx)$/i },
  { label: "SSH private key", pattern: /^id_(?:rsa|dsa|ecdsa|ed25519)$/ },
  { label: "credentials file", pattern: /^credentials(?:\.json)?$/ },
];

/** Content patterns that look like live credentials. */
const SECRET_CONTENT: readonly { label: string; pattern: RegExp }[] = [
  { label: "private key block", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "AWS access key id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: "npm access token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { label: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{36}\b/ },
  { label: "npm registry auth token", pattern: /_authToken\s*=\s*\S+/ },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Normalize a package-relative path (`./dist/a.js` -> `dist/a.js`), or return
 * `undefined` when it is absolute, escapes the package, or uses `\`.
 */
export function normalizePackagePath(path: string): string | undefined {
  if (path === "" || path.startsWith("/") || path.includes("\\") || /^[A-Za-z]:/.test(path)) return undefined;
  const segments = path.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || segments.includes("..")) return undefined;
  return segments.join("/");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether `path` is matched by an npm `files` entry: an exact file, a directory, or a glob. */
export function matchesFilesEntry(entry: string, path: string): boolean {
  const normalized = normalizePackagePath(entry.replace(/\/+$/, ""));
  if (normalized === undefined) return false;
  if (!normalized.includes("*")) return path === normalized || path.startsWith(`${normalized}/`);
  const source = normalized
    .split("**")
    .map((part) => part.split("*").map(escapeRegExp).join("[^/]*"))
    .join(".*");
  return new RegExp(`^${source}(?:/.*)?$`).test(path);
}

class IssueLog {
  readonly issues: SmokeIssue[] = [];

  add(check: SmokeCheckName, message: string, path?: string): void {
    this.issues.push(path === undefined ? { check, message } : { check, message, path });
  }
}

function checkManifest(manifest: Record<string, unknown>, log: IssueLog): void {
  const { name, version } = manifest;
  if (typeof name !== "string" || !PACKAGE_NAME.test(name) || name.length > 214) {
    log.add("manifest", `"name" must be a valid npm package name, got ${JSON.stringify(name)}`);
  }
  if (typeof version !== "string" || !SEMVER.test(version)) {
    log.add("manifest", `"version" must be a semver string, got ${JSON.stringify(version)}`);
  }
  if (manifest.private === true) log.add("manifest", `"private": true blocks publishing`);
}

/** Resolve `bin` into command name -> raw target path, logging malformed entries. */
function collectBins(manifest: Record<string, unknown>, log: IssueLog): Map<string, string> {
  const bins = new Map<string, string>();
  const { bin, name } = manifest;
  if (bin === undefined) return bins;
  if (typeof bin === "string") {
    const command = typeof name === "string" ? name.replace(/^@[^/]+\//, "") : "";
    if (command === "") log.add("bin", `string "bin" requires a package "name" to derive the command`);
    else bins.set(command, bin);
    return bins;
  }
  if (!isRecord(bin)) {
    log.add("bin", `"bin" must be a string or an object of command -> path`);
    return bins;
  }
  for (const [command, target] of Object.entries(bin)) {
    if (!BIN_NAME.test(command)) log.add("bin", `invalid command name ${JSON.stringify(command)}`);
    else if (typeof target !== "string") log.add("bin", `command "${command}" must map to a path string`);
    else bins.set(command, target);
  }
  return bins;
}

/** Resolve a manifest path to a packed file, logging why it cannot be. */
function resolvePacked(
  check: SmokeCheckName,
  label: string,
  target: string,
  packed: ReadonlyMap<string, PackedFile>,
  log: IssueLog,
): PackedFile | undefined {
  const path = normalizePackagePath(target);
  if (path === undefined) {
    log.add(check, `${label} target "${target}" must be a relative path inside the package`);
    return undefined;
  }
  const file = packed.get(path);
  if (file === undefined) log.add(check, `${label} target "${target}" is not in the packed files`, path);
  return file;
}

function checkBins(bins: ReadonlyMap<string, string>, packed: ReadonlyMap<string, PackedFile>, log: IssueLog): void {
  for (const [command, target] of bins) {
    const file = resolvePacked("bin", `bin "${command}"`, target, packed, log);
    if (file === undefined) continue;
    if (!NODE_SHEBANG.test(file.content)) {
      log.add("shebang", `bin "${command}" must start with "#!/usr/bin/env node"`, file.path);
    }
    if (file.mode !== undefined && (file.mode & 0o111) === 0) {
      log.add("shebang", `bin "${command}" is not executable (mode ${file.mode.toString(8)})`, file.path);
    }
  }
}

/** Collect every target string of an `exports` value, keyed by the subpath it serves. */
function collectExportTargets(value: unknown, subpath: string, out: [string, string][], log: IssueLog): void {
  if (value === null) return;
  if (typeof value === "string") {
    out.push([subpath, value]);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectExportTargets(item, subpath, out, log);
    return;
  }
  if (!isRecord(value)) {
    log.add("exports", `"exports" entry for "${subpath}" must be a string, array, object or null`);
    return;
  }
  for (const nested of Object.values(value)) collectExportTargets(nested, subpath, out, log);
}

function checkExports(manifest: Record<string, unknown>, packed: ReadonlyMap<string, PackedFile>, log: IssueLog): void {
  if (typeof manifest.main === "string") resolvePacked("exports", `"main"`, manifest.main, packed, log);
  const { exports } = manifest;
  if (exports === undefined) return;

  const targets: [string, string][] = [];
  if (isRecord(exports)) {
    const keys = Object.keys(exports);
    const subpathKeys = keys.filter((key) => key.startsWith("."));
    if (subpathKeys.length > 0 && subpathKeys.length !== keys.length) {
      log.add("exports", `"exports" must not mix subpaths ("./x") with conditions ("import")`);
      return;
    }
    for (const key of keys) collectExportTargets(exports[key], subpathKeys.length > 0 ? key : ".", targets, log);
  } else {
    collectExportTargets(exports, ".", targets, log);
  }

  for (const [subpath, target] of targets) {
    const label = `exports "${subpath}"`;
    if (!target.startsWith("./")) {
      log.add("exports", `${label} target "${target}" must start with "./"`);
    } else if (!target.includes("*")) {
      resolvePacked("exports", label, target, packed, log);
    } else {
      const path = normalizePackagePath(target);
      if (path === undefined) {
        log.add("exports", `${label} target "${target}" must be a relative path inside the package`);
        continue;
      }
      const pattern = new RegExp(`^${path.split("*").map(escapeRegExp).join(".+")}$`);
      if (![...packed.keys()].some((file) => pattern.test(file))) {
        log.add("exports", `${label} pattern "${target}" matches no packed file`);
      }
    }
  }
}

function checkFilesAllowlist(manifest: Record<string, unknown>, paths: readonly string[], log: IssueLog): void {
  const { files } = manifest;
  if (!Array.isArray(files) || files.length === 0) {
    log.add("files", `"files" must be a non-empty allowlist so only intended files are published`);
    return;
  }
  for (const entry of files) {
    if (typeof entry !== "string") log.add("files", `"files" entries must be strings, got ${JSON.stringify(entry)}`);
    else if (entry.startsWith("!")) continue;
    else if (!paths.some((path) => matchesFilesEntry(entry, path))) {
      log.add("files", `"files" entry "${entry}" matches no packed file`);
    }
  }
}

function checkSecrets(files: readonly PackedFile[], log: IssueLog): void {
  for (const file of files) {
    const basename = file.path.slice(file.path.lastIndexOf("/") + 1);
    const named = SECRET_FILE_NAMES.find(({ pattern }) => pattern.test(basename));
    if (named) log.add("secrets", `${named.label} must not be published`, file.path);
    const lines = file.content.split("\n");
    for (const { label, pattern } of SECRET_CONTENT) {
      const line = lines.findIndex((text) => pattern.test(text));
      // Report the location only, never the matched value.
      if (line !== -1) log.add("secrets", `${label} found on line ${line + 1}`, file.path);
    }
  }
}

function checkReadOnly(manifest: Record<string, unknown>, log: IssueLog): void {
  const { scripts } = manifest;
  if (scripts === undefined) return;
  if (!isRecord(scripts)) {
    log.add("read-only", `"scripts" must be an object`);
    return;
  }
  for (const script of INSTALL_SCRIPTS) {
    if (scripts[script] !== undefined) {
      log.add("read-only", `"${script}" script would run code on every consumer install`);
    }
  }
}

/** Verify a package snapshot before `npm publish`; never throws and never mutates `snapshot`. */
export function verifyNpmPackage(snapshot: PackageSnapshot): SmokeReport {
  const log = new IssueLog();
  const { manifest } = snapshot;
  if (!isRecord(manifest)) {
    log.add("manifest", "package.json must be a JSON object");
    return { ok: false, issues: log.issues };
  }

  const packed = new Map<string, PackedFile>();
  for (const file of snapshot.files) {
    const path = normalizePackagePath(file.path);
    if (path === undefined) log.add("files", `packed path "${file.path}" escapes the package root`);
    else packed.set(path, { ...file, path });
  }
  const files = [...packed.values()];

  checkManifest(manifest, log);
  checkBins(collectBins(manifest, log), packed, log);
  checkExports(manifest, packed, log);
  checkFilesAllowlist(manifest, [...packed.keys()], log);
  checkSecrets(files, log);
  checkReadOnly(manifest, log);
  return { ok: log.issues.length === 0, issues: log.issues };
}

/** Render a report as one line per issue followed by a summary line. */
export function renderSmokeReport(report: SmokeReport): string {
  const lines = report.issues.map(
    (issue) => `FAIL ${issue.check}: ${issue.message}${issue.path === undefined ? "" : ` (${issue.path})`}`,
  );
  lines.push(report.ok ? "package smoke passed" : `package smoke failed (${report.issues.length} issues)`);
  return `${lines.join("\n")}\n`;
}
