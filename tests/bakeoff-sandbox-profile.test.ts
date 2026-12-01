// #298: the judge sandbox's additions to the #296 cell policy, as pure checks (no sandbox-exec needed):
// extra writable dirs (the judge's work dir), read-only paths inside the cell (its seeded login copy),
// CLAUDE_CONFIG_DIR dropped by the shim, and HOME top-level entries listed in `caught`.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { spawnSync } from "node:child_process";

import { homeCatches, prepareCellSandbox, renderProfile, scrubNames } from "../src/bakeoff/sandbox.ts";

let root: string;
before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ach-sbx-profile-")));
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("bakeoff sandbox profile additions (#298)", () => {
  it("writeDirs are allowed, readOnly paths (even not yet created) are re-denied after the cell allow", () => {
    const cell = path.join(root, "judge-A");
    const work = path.join(root, "work-A");
    fs.mkdirSync(path.join(cell, "home"), { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    const login = path.join(cell, "home", ".codex", "auth.json");
    const prof = renderProfile({ cellDir: cell, cacheDir: cell, realHome: root, tag: "T", writeDirs: [work], readOnly: [login] });
    const allowAt = prof.indexOf("(allow file-write*");
    const workAt = prof.indexOf(`(subpath "${work}")`);
    const loginAt = prof.indexOf(`(literal "${login}")`);
    assert.ok(allowAt >= 0 && workAt > allowAt, `work dir in the allow block:\n${prof}`);
    const denyAgain = prof.indexOf("(deny file-write*", allowAt);
    assert.ok(loginAt > denyAgain && denyAgain > workAt, `login copy in the re-deny block, after the allow:\n${prof}`);
  });

  it("without the new keys the profile is unchanged (builder cells)", () => {
    const cell = path.join(root, "cell");
    fs.mkdirSync(cell, { recursive: true });
    const a = renderProfile({ cellDir: cell, cacheDir: cell, realHome: root, tag: "T" });
    const b = renderProfile({ cellDir: cell, cacheDir: cell, realHome: root, tag: "T", writeDirs: [], readOnly: [] });
    assert.equal(a, b);
  });

  it("prepareCellSandbox passes writeDirs and readOnly into profile.sb", () => {
    const cell = path.join(root, "judge-B");
    const work = path.join(root, "work-B");
    fs.mkdirSync(path.join(cell, "bin"), { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    const sb = prepareCellSandbox("seatbelt", { dir: cell, bin: path.join(cell, "bin") }, path.join(cell, "cache"), { pathVar: "", writeDirs: [work], readOnly: [path.join(cell, "home", ".codex", "auth.json")] });
    const prof = fs.readFileSync(sb.profile!, "utf8");
    assert.match(prof, new RegExp(`subpath "${work}"`));
    assert.match(prof, /literal ".*judge-B\/home\/\.codex\/auth\.json"/);
  });

  it("the shim drops CLAUDE_CONFIG_DIR", () => {
    assert.ok(scrubNames({}).includes("CLAUDE_CONFIG_DIR"));
  });

  it("homeCatches lists new top-level HOME entries when given the before-listing", () => {
    const home = path.join(root, "home-c");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    const before = fs.readdirSync(home);
    fs.writeFileSync(path.join(home, ".zshrc"), "x");
    fs.mkdirSync(path.join(home, ".agents", "skills", "s"), { recursive: true });
    fs.mkdirSync(path.join(home, ".claude", "skills", "k"), { recursive: true });
    assert.deepEqual(homeCatches(home, ["~/.claude/skills", "~/.agents/skills"], { before }), ["~/.claude/skills (1)", "~/.agents/skills (1)", "~/.agents", "~/.zshrc"]);
    assert.deepEqual(homeCatches(home, ["~/.claude/skills"]), ["~/.claude/skills (1)"], "no top listing without `before` (builder cells)");
  });
});

// #303: an agy cell reported its keychain-write denials (through the cell HOME's Library/Keychains link)
// and its self-update probe (~/.local/bin/.update_test*) as sandbox violations on every run.
describe("bakeoff sandbox: agy keychain and self-update noise (#303)", () => {
  it("the real Keychains dir is denied quietly (no-log), after every tagged rule", () => {
    const cell = path.join(root, "cell-kc");
    fs.mkdirSync(path.join(root, "Library", "Keychains"), { recursive: true });
    fs.mkdirSync(cell, { recursive: true });
    const prof = renderProfile({ cellDir: cell, cacheDir: cell, realHome: root, tag: "T" });
    const rule = `(deny file-write* (with no-log) (subpath "${path.join(root, "Library", "Keychains")}"))`;
    const at = prof.indexOf(rule);
    assert.ok(at >= 0, `quiet keychain deny present:\n${prof}`);
    assert.ok(at > prof.lastIndexOf("(deny file-write*\n"), `the quiet rule comes after the tagged re-deny (last match wins):\n${prof}`);
    assert.ok(at > prof.indexOf("(allow file-write*"), "and after the cell allow");
    // Nothing else in the profile goes quiet.
    assert.equal(prof.split("no-log").length - 1, 1);
  });

  it("every cell shim runs agy with self-update off (the literal 'true'; agy ignores '1'), over a host value", () => {
    const cell = path.join(root, "cell-upd");
    const fake = path.join(root, "fake-agy-bin");
    fs.mkdirSync(path.join(cell, "bin"), { recursive: true });
    fs.mkdirSync(fake, { recursive: true });
    fs.writeFileSync(path.join(fake, "agy"), '#!/bin/sh\nprintf %s "$AGY_CLI_DISABLE_AUTO_UPDATE"\n');
    fs.chmodSync(path.join(fake, "agy"), 0o755);
    const sb = prepareCellSandbox("home", { dir: cell, bin: path.join(cell, "bin") }, path.join(cell, "cache"), { pathVar: fake });
    assert.ok(sb.shims.agy !== undefined, "agy shimmed");
    const r = spawnSync(path.join(sb.binDir, "agy"), [], { env: { PATH: "/usr/bin:/bin", AGY_CLI_DISABLE_AUTO_UPDATE: "1" }, encoding: "utf8" });
    assert.equal(r.stdout, "true");
  });
});
