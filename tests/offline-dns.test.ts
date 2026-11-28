// --offline must refuse every DNS query for a non-loopback name, however the
// caller imported node:dns (#273). Node rebinds named imports through
// syncBuiltinESMExports(); Bun never does, and the standalone binary is Bun, so
// the guard also patches Bun.dns and the Resolver prototypes. The same probe
// runs from source on this runtime, as a bundle on Node and on Bun, and as a
// `bun build --compile` binary, because a bundle binds its imports before the
// guard installs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OFFLINE = fileURLToPath(new URL("../src/core/offline.ts", import.meta.url));
const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
const bunOnPath = spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0;
const dir = mkdtempSync(join(tmpdir(), "ach-offline-dns-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// Each probe calls a DNS query and reports how it ended SYNCHRONOUSLY: the
// guard throws before any query is sent, so "allowed" means a real query
// started. Only loopback names are allowed through, so no probe leaves the host.
const PROBE = `import { installOfflineGuard, uninstallOfflineGuard } from ${JSON.stringify(OFFLINE)};
import dns, { lookup, resolve4, reverse, lookupService, Resolver } from "node:dns";
import * as dnsNs from "node:dns";
import { lookup as pLookup, resolve4 as pResolve4, Resolver as PResolver } from "node:dns/promises";
const bunDns = globalThis.Bun?.dns;
const before = { lookup: dns.lookup, bunLookup: bunDns?.lookup, proto: Resolver.prototype.resolve4 };
const out = [];
const probe = (label, fn) => {
  try { const r = fn(); if (r && typeof r.catch === "function") r.catch(() => {}); out.push(label + "=allowed"); }
  catch (e) { out.push(label + "=" + e.name); }
};
const noop = () => {};
installOfflineGuard();
probe("named-lookup", () => lookup("example.com", noop));
probe("named-lookup-opts", () => lookup("example.com", { all: true }, noop));
probe("ns-lookup", () => dnsNs.lookup("example.com", noop));
probe("default-lookup", () => dns.lookup("example.com", noop));
probe("promises-named-lookup", () => pLookup("example.com"));
probe("promises-prop-lookup", () => dns.promises.lookup("example.com"));
probe("named-resolve4", () => resolve4("example.com", noop));
probe("promises-resolve4", () => pResolve4("example.com"));
probe("resolver-resolve4", () => new Resolver().resolve4("example.com", noop));
probe("promises-resolver-resolve4", () => new PResolver().resolve4("example.com"));
probe("named-reverse", () => reverse("8.8.8.8", noop));
probe("named-lookupService", () => lookupService("8.8.8.8", 53, noop));
if (bunDns) probe("bun-dns-lookup", () => bunDns.lookup("example.com"));
probe("loopback-lookup", () => lookup("localhost", noop));
probe("loopback-promises", () => pLookup("127.0.0.1"));
uninstallOfflineGuard();
out.push("restored=" + (dns.lookup === before.lookup) + "," + (Resolver.prototype.resolve4 === before.proto) + "," + (bunDns ? bunDns.lookup === before.bunLookup : true));
console.log(out.join("\\n"));
`;
const probeTs = join(dir, "probe.ts");
writeFileSync(probeTs, PROBE);

const BLOCKED = [
  "named-lookup", "named-lookup-opts", "ns-lookup", "default-lookup", "promises-named-lookup", "promises-prop-lookup",
  "named-resolve4", "promises-resolve4", "resolver-resolve4", "promises-resolver-resolve4", "named-reverse", "named-lookupService",
];

function check(label: string, cmd: string, args: string[]): void {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.BUN_OPTIONS;
  const r = spawnSync(cmd, args, { encoding: "utf8", env, cwd: ROOT, timeout: 60_000 });
  assert.equal(r.status, 0, `${label}: exit ${r.status}\n${r.stderr}`);
  const got = new Map(r.stdout.trim().split("\n").map((l) => l.split("=") as [string, string]));
  const wrong = BLOCKED.filter((k) => got.get(k) !== "OfflineViolation").map((k) => `${k}=${got.get(k)}`);
  if (got.has("bun-dns-lookup") && got.get("bun-dns-lookup") !== "OfflineViolation") wrong.push(`bun-dns-lookup=${got.get("bun-dns-lookup")}`);
  assert.deepEqual(wrong, [], `${label}: not refused under --offline:\n${r.stdout}`);
  assert.equal(got.get("loopback-lookup"), "allowed", `${label}: loopback must stay allowed`);
  assert.equal(got.get("loopback-promises"), "allowed", `${label}: loopback must stay allowed`);
  assert.equal(got.get("restored"), "true,true,true", `${label}: uninstall must restore the originals`);
}

describe("--offline refuses DNS queries in every import form (#273)", () => {
  it(`from source on this runtime (${isBun ? "bun" : "node"})`, () => {
    check("source", process.execPath, isBun ? [probeTs] : ["--import", "tsx", probeTs]);
  });

  describe("built with bun", { skip: bunOnPath ? false : "bun not on PATH" }, () => {
    const bundle = join(dir, "probe.mjs");
    const binary = join(dir, "probe-bin");
    const build = (args: string[]): void => {
      const r = spawnSync("bun", ["build", probeTs, ...args], { encoding: "utf8", cwd: dir, timeout: 120_000 });
      assert.equal(r.status, 0, r.stderr);
    };

    it("bundle (--target node) run by node", () => {
      build(["--target", "node", "--outfile", bundle]);
      check("bundle on node", "node", [bundle]);
    });

    it("bundle (--target node) run by bun", () => {
      build(["--target", "node", "--outfile", bundle]);
      check("bundle on bun", "bun", [bundle]);
    });

    it("standalone binary (bun build --compile)", { timeout: 180_000 }, () => {
      build(["--compile", "--outfile", binary]);
      check("binary", binary, []);
    });
  });
});
