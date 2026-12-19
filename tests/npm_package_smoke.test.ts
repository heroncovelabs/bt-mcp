import { describe, expect, it } from "vitest";
import {
  matchesFilesEntry,
  normalizePackagePath,
  renderSmokeReport,
  verifyNpmPackage,
  type PackageSnapshot,
  type PackedFile,
  type SmokeCheckName,
} from "../src/npm_package_smoke.js";

const BIN_SOURCE = "#!/usr/bin/env node\nimport './index.js';\n";

function goodManifest(): Record<string, unknown> {
  return {
    name: "bt-mcp",
    version: "0.1.0",
    type: "module",
    main: "./dist/index.js",
    bin: { "bt-mcp": "./dist/bin_mcp.js" },
    exports: {
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
      "./tools/*": "./dist/tools/*.js",
      "./package.json": "./package.json",
      "./internal/*": null,
    },
    files: ["dist", "README.md"],
    scripts: { test: "vitest run", prepublishOnly: "npm test" },
  };
}

function goodFiles(): PackedFile[] {
  return [
    { path: "package.json", content: "{}" },
    { path: "README.md", content: "# bt-mcp\n" },
    { path: "dist/index.js", content: "export {};\n", mode: 0o644 },
    { path: "dist/index.d.ts", content: "export {};\n", mode: 0o644 },
    { path: "dist/bin_mcp.js", content: BIN_SOURCE, mode: 0o755 },
    { path: "dist/tools/subnet.js", content: "export {};\n" },
  ];
}

function snapshot(
  manifest: Record<string, unknown> = goodManifest(),
  files: PackedFile[] = goodFiles(),
): PackageSnapshot {
  return { manifest, files };
}

function checksOf(snap: PackageSnapshot): SmokeCheckName[] {
  return verifyNpmPackage(snap).issues.map((issue) => issue.check);
}

function messagesOf(snap: PackageSnapshot): string[] {
  return verifyNpmPackage(snap).issues.map((issue) => issue.message);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

describe("verifyNpmPackage happy path", () => {
  it("accepts a well-formed package", () => {
    expect(verifyNpmPackage(snapshot())).toEqual({ ok: true, issues: [] });
  });

  it("accepts a package without bin, exports or scripts", () => {
    const manifest = { name: "@bt/lib", version: "1.2.3-beta.1+build.5", files: ["lib/"] };
    const files = [{ path: "lib/a.js", content: "" }];
    expect(verifyNpmPackage(snapshot(manifest, files)).ok).toBe(true);
  });

  it("derives the command from an unscoped name for a string bin", () => {
    const manifest = { ...goodManifest(), name: "@bt/cli", bin: "dist/bin_mcp.js" };
    expect(verifyNpmPackage(snapshot(manifest)).ok).toBe(true);
  });

  it("accepts string and array exports", () => {
    expect(verifyNpmPackage(snapshot({ ...goodManifest(), exports: "./dist/index.js" })).ok).toBe(true);
    expect(
      verifyNpmPackage(snapshot({ ...goodManifest(), exports: [{ import: "./dist/index.js" }, "./dist/index.js"] })).ok,
    ).toBe(true);
  });

  it("is deterministic and never mutates the snapshot", () => {
    const frozen = deepFreeze(snapshot());
    const before = JSON.stringify(frozen);
    const first = verifyNpmPackage(frozen);
    expect(verifyNpmPackage(frozen)).toEqual(first);
    expect(JSON.stringify(frozen)).toBe(before);
  });

  it("skips the executable check when the mode is unknown", () => {
    const files = goodFiles().map((file) => (file.path === "dist/bin_mcp.js" ? { path: file.path, content: BIN_SOURCE } : file));
    expect(verifyNpmPackage(snapshot(goodManifest(), files)).ok).toBe(true);
  });
});

describe("manifest checks", () => {
  it("rejects a non-object manifest", () => {
    for (const manifest of [null, "bt-mcp", [], 42]) {
      expect(verifyNpmPackage({ manifest, files: [] })).toEqual({
        ok: false,
        issues: [{ check: "manifest", message: "package.json must be a JSON object" }],
      });
    }
  });

  it("rejects invalid names, versions and private packages", () => {
    for (const name of ["", "BT-MCP", "bt mcp", ".hidden", undefined, "a".repeat(215)]) {
      expect(checksOf(snapshot({ ...goodManifest(), name }))).toContain("manifest");
    }
    for (const version of ["1.0", "v1.0.0", 1, undefined]) {
      expect(checksOf(snapshot({ ...goodManifest(), version }))).toEqual(["manifest"]);
    }
    expect(messagesOf(snapshot({ ...goodManifest(), private: true }))).toEqual([`"private": true blocks publishing`]);
  });
});

describe("bin checks", () => {
  it("reports a bin target missing from the packed files", () => {
    const report = verifyNpmPackage(snapshot({ ...goodManifest(), bin: { "bt-mcp": "./dist/missing.js" } }));
    expect(report.issues).toEqual([
      {
        check: "bin",
        message: `bin "bt-mcp" target "./dist/missing.js" is not in the packed files`,
        path: "dist/missing.js",
      },
    ]);
  });

  it("rejects bin targets outside the package", () => {
    for (const target of ["../evil.js", "/usr/bin/node", "dist\\bin.js", "C:/bin.js", "./"]) {
      expect(messagesOf(snapshot({ ...goodManifest(), bin: { x: target } }))).toEqual([
        `bin "x" target "${target}" must be a relative path inside the package`,
      ]);
    }
  });

  it("rejects malformed bin declarations", () => {
    expect(checksOf(snapshot({ ...goodManifest(), bin: ["dist/bin_mcp.js"] }))).toEqual(["bin"]);
    expect(checksOf(snapshot({ ...goodManifest(), bin: { "bad name": "./dist/bin_mcp.js" } }))).toEqual(["bin"]);
    expect(checksOf(snapshot({ ...goodManifest(), bin: { x: 1 } }))).toEqual(["bin"]);
    expect(checksOf(snapshot({ ...goodManifest(), name: undefined, bin: "dist/bin_mcp.js" }))).toEqual([
      "manifest",
      "bin",
    ]);
  });
});

describe("shebang checks", () => {
  function withBin(content: string, mode?: number): PackageSnapshot {
    const files = goodFiles().map((file) =>
      file.path === "dist/bin_mcp.js" ? { path: file.path, content, ...(mode === undefined ? {} : { mode }) } : file,
    );
    return snapshot(goodManifest(), files);
  }

  it("accepts env and absolute node shebangs", () => {
    for (const line of ["#!/usr/bin/env node", "#!/usr/bin/env -S node --no-warnings", "#!/usr/local/bin/node"]) {
      expect(verifyNpmPackage(withBin(`${line}\n`, 0o755)).ok).toBe(true);
    }
  });

  it("rejects a missing, misplaced or non-node shebang", () => {
    for (const content of ["console.log(1);\n", "\n#!/usr/bin/env node\n", "#!/bin/sh\n", "#!/usr/bin/env nodejs\n"]) {
      expect(verifyNpmPackage(withBin(content, 0o755)).issues).toEqual([
        { check: "shebang", message: `bin "bt-mcp" must start with "#!/usr/bin/env node"`, path: "dist/bin_mcp.js" },
      ]);
    }
  });

  it("rejects a bin file without an executable bit", () => {
    expect(messagesOf(withBin(BIN_SOURCE, 0o644))).toEqual([`bin "bt-mcp" is not executable (mode 644)`]);
    expect(verifyNpmPackage(withBin(BIN_SOURCE, 0o744)).ok).toBe(true);
  });
});

describe("exports checks", () => {
  it("reports missing main and export targets", () => {
    const manifest = { ...goodManifest(), main: "dist/gone.js", exports: { ".": { import: "./dist/gone.mjs" } } };
    expect(messagesOf(snapshot(manifest))).toEqual([
      `"main" target "dist/gone.js" is not in the packed files`,
      `exports "." target "./dist/gone.mjs" is not in the packed files`,
    ]);
  });

  it("requires ./-relative targets that stay inside the package", () => {
    expect(messagesOf(snapshot({ ...goodManifest(), exports: { ".": "dist/index.js" } }))).toEqual([
      `exports "." target "dist/index.js" must start with "./"`,
    ]);
    expect(messagesOf(snapshot({ ...goodManifest(), exports: { "./x": "./../x.js" } }))).toEqual([
      `exports "./x" target "./../x.js" must be a relative path inside the package`,
    ]);
    expect(messagesOf(snapshot({ ...goodManifest(), exports: { "./x/*": "./../*.js" } }))).toEqual([
      `exports "./x/*" target "./../*.js" must be a relative path inside the package`,
    ]);
  });

  it("reports subpath patterns that match no packed file", () => {
    expect(messagesOf(snapshot({ ...goodManifest(), exports: { "./cli/*": "./dist/cli/*.js" } }))).toEqual([
      `exports "./cli/*" pattern "./dist/cli/*.js" matches no packed file`,
    ]);
  });

  it("rejects mixing subpaths with conditions and invalid entry types", () => {
    expect(checksOf(snapshot({ ...goodManifest(), exports: { ".": "./dist/index.js", import: "./dist/index.js" } }))).toEqual([
      "exports",
    ]);
    expect(checksOf(snapshot({ ...goodManifest(), exports: { ".": 5 } }))).toEqual(["exports"]);
  });
});

describe("files allowlist checks", () => {
  it("requires a non-empty files allowlist", () => {
    for (const files of [undefined, [], "dist"]) {
      expect(checksOf(snapshot({ ...goodManifest(), files }))).toEqual(["files"]);
    }
  });

  it("reports entries that match nothing and non-string entries", () => {
    expect(messagesOf(snapshot({ ...goodManifest(), files: ["dist", "bin", 7, "!dist/*.map"] }))).toEqual([
      `"files" entry "bin" matches no packed file`,
      `"files" entries must be strings, got 7`,
    ]);
  });

  it("reports packed paths escaping the package root", () => {
    const files = [...goodFiles(), { path: "../outside.js", content: "" }];
    expect(messagesOf(snapshot(goodManifest(), files))).toEqual([`packed path "../outside.js" escapes the package root`]);
  });

  it("matches files entries as files, directories and globs", () => {
    expect(matchesFilesEntry("README.md", "README.md")).toBe(true);
    expect(matchesFilesEntry("./dist/", "dist/a/b.js")).toBe(true);
    expect(matchesFilesEntry("dist", "distx/a.js")).toBe(false);
    expect(matchesFilesEntry("dist/*.js", "dist/a.js")).toBe(true);
    expect(matchesFilesEntry("dist/*.js", "dist/a/b.js")).toBe(false);
    expect(matchesFilesEntry("dist/**/*.js", "dist/a/b.js")).toBe(true);
    expect(matchesFilesEntry("*.md", "README.md")).toBe(true);
    expect(matchesFilesEntry("../dist", "dist/a.js")).toBe(false);
  });
});

describe("secret artifact checks", () => {
  function withExtra(file: PackedFile): PackageSnapshot {
    return snapshot(goodManifest(), [...goodFiles(), file]);
  }

  it("rejects credential files by name", () => {
    const cases: [string, string][] = [
      [".env", "dotenv file"],
      ["dist/.env.production", "dotenv file"],
      [".npmrc", "npm credentials file"],
      ["dist/server.pem", "private key file"],
      ["keys/id_ed25519", "SSH private key"],
      ["dist/credentials.json", "credentials file"],
    ];
    for (const [path, label] of cases) {
      expect(verifyNpmPackage(withExtra({ path, content: "" })).issues).toEqual([
        { check: "secrets", message: `${label} must not be published`, path },
      ]);
    }
  });

  it("rejects credential-looking content without echoing the value", () => {
    const awsKey = "AKIA" + "ABCD".repeat(4);
    const npmToken = "npm_" + "a1B2".repeat(9);
    const githubToken = "ghp_" + "x9Y8".repeat(9);
    const keyBlock = "-----BEGIN " + "RSA PRIVATE KEY-----";
    const cases: [string, string][] = [
      [`const id = "${awsKey}";`, "AWS access key id"],
      [`token=${npmToken}`, "npm access token"],
      [`auth: ${githubToken}`, "GitHub token"],
      [keyBlock, "private key block"],
      ["//registry.npmjs.org/:_authToken=hunter2", "npm registry auth token"],
    ];
    for (const [secret, label] of cases) {
      const report = verifyNpmPackage(withExtra({ path: "dist/config.js", content: `// config\n${secret}\n` }));
      expect(report.issues).toEqual([{ check: "secrets", message: `${label} found on line 2`, path: "dist/config.js" }]);
      expect(renderSmokeReport(report)).not.toContain(secret);
    }
  });

  it("ignores lookalikes that are not credentials", () => {
    const content = "const AKIA = 1; // npm_token placeholder\n-----BEGIN PUBLIC KEY-----\n";
    expect(verifyNpmPackage(withExtra({ path: "dist/env.js", content })).ok).toBe(true);
    expect(verifyNpmPackage(withExtra({ path: "dist/environment.js", content: "" })).ok).toBe(true);
  });
});

describe("read-only guardrails", () => {
  it("rejects install-time lifecycle scripts", () => {
    const scripts = { preinstall: "node a.js", install: "node b.js", postinstall: "node c.js", test: "vitest" };
    expect(messagesOf(snapshot({ ...goodManifest(), scripts }))).toEqual([
      `"preinstall" script would run code on every consumer install`,
      `"install" script would run code on every consumer install`,
      `"postinstall" script would run code on every consumer install`,
    ]);
  });

  it("rejects a non-object scripts field", () => {
    expect(checksOf(snapshot({ ...goodManifest(), scripts: "postinstall" }))).toEqual(["read-only"]);
  });
});

describe("normalizePackagePath", () => {
  it("normalizes relative paths and rejects escaping ones", () => {
    expect(normalizePackagePath("./dist//a.js")).toBe("dist/a.js");
    expect(normalizePackagePath("dist/./a.js")).toBe("dist/a.js");
    for (const path of ["", ".", "./", "/abs", "a/../../b", "a\\b", "C:/x"]) {
      expect(normalizePackagePath(path)).toBeUndefined();
    }
  });
});

describe("renderSmokeReport", () => {
  it("renders a passing report", () => {
    expect(renderSmokeReport(verifyNpmPackage(snapshot()))).toBe("package smoke passed\n");
  });

  it("renders one line per issue and a summary", () => {
    const report = verifyNpmPackage(snapshot({ ...goodManifest(), private: true, files: undefined }));
    expect(renderSmokeReport(report)).toBe(
      [
        `FAIL manifest: "private": true blocks publishing`,
        `FAIL files: "files" must be a non-empty allowlist so only intended files are published`,
        "package smoke failed (2 issues)",
        "",
      ].join("\n"),
    );
  });
});
