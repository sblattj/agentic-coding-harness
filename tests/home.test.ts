import "./support/no-network.mjs";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { homeDir } from "../src/core/home.ts";

const os = () => "/os/account/home";

describe("homeDir", () => {
  it("returns $HOME when set and non-empty on POSIX", () => {
    assert.equal(homeDir({ HOME: "/tmp/x" }, "linux", os), "/tmp/x");
    assert.equal(homeDir({ HOME: "/tmp/x" }, "darwin", os), "/tmp/x");
  });
  it("falls back to os.homedir() when $HOME is unset or empty", () => {
    assert.equal(homeDir({}, "linux", os), "/os/account/home");
    assert.equal(homeDir({ HOME: "" }, "darwin", os), "/os/account/home");
  });
  it("always defers to os.homedir() on win32", () => {
    assert.equal(homeDir({ HOME: "/tmp/x" }, "win32", os), "/os/account/home");
  });
  it("reads process.env.HOME at call time by default", () => {
    const saved = process.env.HOME;
    try {
      process.env.HOME = "/tmp/runtime-change";
      if (process.platform !== "win32") assert.equal(homeDir(), "/tmp/runtime-change");
    } finally {
      if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved;
    }
  });
});
