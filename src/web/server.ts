// Dashboard web server: static assets, run JSON API, asciicast replays,
// and the /ws endpoints (runs list broadcast, per-run live tail, PTY relay).
//
// Built on node:http + the `ws` package (Bun implements both, so this one
// code path serves Bun and Node identically — no runtime branching).
//
// Pulls the wildcard ambient module declarations for the text-embedded
// assets (./assets.d.ts) into any program that includes this file, even
// when the ambient file itself is outside the program's include globs.
/// <reference path="./assets.d.ts" />
//
// Live per-run text is NOT taken from the hub topic: hub broadcasts carry
// raw AgentEvents, which the dashboard cannot render. Instead each run
// socket runs its own transcript tailer that forwards eventToText output.
import { handleDesksApi, PRIVILEGED_NEEDS_TOKEN } from "./desks-api.ts";
import { open as openFile, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { WebSocketServer, type RawData, type WebSocket as WsSocket } from "ws";
import type { AgentEvent } from "../core/types.ts";
import { readRunRecord, resolveRawTranscript, type RunRecord } from "../core/registry.ts";
import { applyRunFilter, EVENT_SCAN_MAX_BYTES, parseRunFilter } from "./run-filter.ts";
import { slimRunRecord, windowRuns, type RunListWindow } from "./run-window.ts";
import { RunEventHub, RUN_TOPIC_PREFIX, RUNS_TOPIC, type WsPublisher } from "./hub.ts";
import { computeGlobalStats, STATS_WINDOWS, windowSinceMs, type StatsWindow } from "./stats.ts";
import { COMPARE_GROUP_ALIASES, COMPARE_GROUP_KEYS, computeCompareRows, isCompareGroupKey, resolveCompareGroupBy } from "./compare.ts";
import type { RunSource } from "./run-source.ts";
import { eventToText, eventsToAsciicast } from "./asciicast.ts";
import { deriveRunObservability } from "./derive.ts";
import { createFrameAnnotator, type ContextFrame, type FrameAnnotator } from "./context-frames.ts";
import { collectQueueViews } from "../core/queue-view.ts";
import { createPricer, pricingMeta, statedCostUsd, type Pricer } from "../core/pricing.ts";
import { renderQueuesPage } from "./queues.ts";
import { PtyManager } from "./pty-manager.ts";
import { checkHostOrigin, checkJsonBody } from "./request-guard.ts";
import { queryHasToken, requestHasToken, tokenCookie } from "./auth.ts";
import { existsSync, readFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { readLiveInfo } from "../interactive/live-registry.ts";
import { connectLive, continueLive, listConfirmedLiveRuns, PendingInput, probeLive, type LiveClient } from "../interactive/live-socket.ts";
import { compositionInput } from "../core/context-composition.ts";

export interface WebServerOptions {
  port: number;
  host: string;
  token?: string;
  stateDir: string;
  ptyManager?: PtyManager;
  /** Where run records come from; default is the state-dir filesystem. */
  runSource?: RunSource;
  /** Public URL of the external source, surfaced by GET /health. */
  sourceUrl?: string;
  /** #198: bound every run-list view to the newest page (see run-window.ts).
   *  Unset = the historical full snapshot. `ach web` always sets it. */
  listWindow?: RunListWindow;
}

export interface WebServerHandle {
  port: number;
  close(): Promise<void>;
}

interface RunsSocketData {
  mode: "runs";
}

interface RunSocketData {
  mode: "run";
  runId: string;
  tailer: ReturnType<typeof setInterval> | null;
  ended: boolean;
}

interface PtySocketData {
  mode: "pty";
  sessionId: string;
  offData: (() => void) | null;
  offExit: (() => void) | null;
  closed: boolean;
}

/** #195: a browser attached to an interactive run's PTY (owned by `ach run`). */
interface LivePtySocketData {
  mode: "livepty";
  runId: string;
  socket: string;
  client: LiveClient | null;
  closed: boolean;
  /** Messages from the browser that arrived before the live socket connected. */
  pending: PendingInput;
}

/** PTY ids of the form run:<runId> address an interactive run's own PTY. */
export const RUN_PTY_PREFIX = "run:";
/** Input held per browser pane while its live socket connects. */
const LIVE_PENDING_MAX = 64 * 1024;

type WsData = RunsSocketData | RunSocketData | PtySocketData | LivePtySocketData;

/** A live dashboard websocket plus the bookkeeping the server keeps for it. */
interface DashSocket {
  ws: WsSocket;
  data: WsData;
  /** Heartbeat liveness flag; a socket that misses a ping round is dead. */
  alive: boolean;
  topics: Set<string>;
}

const NOT_LIVE_AFTER_MS = 60_000;
const TAIL_INTERVAL_MS = 500;
const HEARTBEAT_MS = 30_000;
const RUN_ACTION_ROUTE = /^\/api\/runs\/([^/]+)\/([^/]+)$/;
const RUN_ROUTE = /^\/api\/runs\/([^/]+)$/;
const PTY_KILL_ROUTE = /^\/api\/pty\/([^/]+)\/kill$/;
const PTY_WS_ROUTE = /^\/ws\/pty\/([^/]+)$/;
const LIVE_ROUTE = /^\/api\/live\/([^/]+)(?:\/(continue))?$/;

/** First EVENT_SCAN_MAX_BYTES of a run's transcript, or null when it has none (#68 qin=events). */
async function readTranscriptHead(stateDir: string, rec: RunRecord): Promise<string | null> {
  const file = resolveRawTranscript(stateDir, rec);
  if (file === "") return null;
  let fh;
  try {
    fh = await openFile(file, "r");
    const buf = Buffer.alloc(EVENT_SCAN_MAX_BYTES);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function jsonError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

function notFound(res: ServerResponse): void {
  jsonError(res, 404, "not found");
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Embedded asset fallbacks: `bun build` inlines these text imports, so the
// single-file bundle serves the dashboard with no sibling files on disk.
// Under plain `node --import tsx` from the source tree the disk read above
// always succeeds and these dynamic imports never execute (Node itself has
// no "text" import-attribute type). Note: bun-types types `*.html` modules
// as HTMLBundle; with the { type: "text" } attribute every runtime hands
// back the file's source string, hence the cast.
const text = (m: { default: unknown }): string => m.default as string;
const embeddedLoaders: Record<string, () => Promise<string>> = {
  "index.html": () => import("./index.html", { with: { type: "text" } }).then(text),
  "grid.html": () => import("./grid.html", { with: { type: "text" } }).then(text),
  "compare.html": () => import("./compare.html", { with: { type: "text" } }).then(text),
  "trio.html": () => import("./trio.html", { with: { type: "text" } }).then(text),
  "desks.html": () => import("./desks.html", { with: { type: "text" } }).then(text),
  "term-pane.html": () => import("./term-pane.html", { with: { type: "text" } }).then(text),
  "feed.js": () => import("./feed.js", { with: { type: "text" } }).then(text),
  "vendor/xterm/xterm.js": () =>
    import("./vendor/xterm/xterm.js", { with: { type: "text" } }).then(text),
  "vendor/xterm/xterm.css": () =>
    import("./vendor/xterm/xterm.css", { with: { type: "text" } }).then(text),
  "vendor/xterm/addon-fit.js": () =>
    import("./vendor/xterm/addon-fit.js", { with: { type: "text" } }).then(text),
  "vendor/xterm/addon-web-links.js": () =>
    import("./vendor/xterm/addon-web-links.js", { with: { type: "text" } }).then(text),
  "vendor/xterm/addon-webgl.js": () =>
    import("./vendor/xterm/addon-webgl.js", { with: { type: "text" } }).then(text),
  "vendor/xterm/LICENSE": () =>
    import("./vendor/xterm/LICENSE", { with: { type: "text" } }).then(text),
};

/** Read a served asset relative to this module. Disk copy first (source
 *  tree / installed package layout); embedded text fallback for the
 *  single-file bundle. Null when the asset does not exist at all. */
async function readAsset(rel: string): Promise<string | null> {
  try {
    return await readFile(new URL(`./${rel}`, import.meta.url), "utf8");
  } catch {
    const embedded = embeddedLoaders[rel];
    if (embedded === undefined) return null;
    try {
      return await embedded();
    } catch {
      return null;
    }
  }
}

function vendorContentType(name: string): string {
  if (name.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (name.endsWith(".css")) return "text/css; charset=utf-8";
  if (name.endsWith(".map")) return "application/json; charset=utf-8";
  return "text/plain; charset=utf-8";
}

/** Full raw AgentEvent with the rendered text attached (client reads .text)
 *  and, for metered agents, the per-frame context reading (`ctx`, see
 *  ./context-frames.ts). Both fields are additive and optional. A stated cost
 *  of 0 that is no price (statedCostUsd) is left out: the client has no pricer. */
function backlogEvent(
  raw: AgentEvent,
  pricer: Pricer,
  annotator?: FrameAnnotator | null,
): AgentEvent & { text?: string; ctx?: ContextFrame } {
  let ev = raw;
  const stated = raw.type === "usage" || raw.type === "model_call_end" ? raw.usage : undefined;
  if (stated?.costUsd === 0 && statedCostUsd(pricer, stated) === undefined) {
    const { costUsd: _zero, ...usage } = stated;
    ev = { ...raw, usage } as AgentEvent;
  }
  const text = eventToText(ev);
  const ctx = annotator?.annotate(ev);
  if (text === null && ctx === undefined) return ev;
  return { ...ev, ...(text === null ? {} : { text }), ...(ctx === undefined ? {} : { ctx }) };
}

function safeSend(ws: WsSocket, payload: string): void {
  try {
    if (ws.readyState === ws.OPEN) ws.send(payload);
  } catch {
    // socket died mid-send; the tailer stops via the close handler
  }
}

function rawToString(msg: RawData): string {
  if (typeof msg === "string") return msg;
  if (Array.isArray(msg)) return Buffer.concat(msg as Buffer[]).toString("utf8");
  if (msg instanceof Buffer) return msg.toString("utf8");
  return Buffer.from(msg as ArrayBuffer).toString("utf8");
}

function isRunLive(stateDir: string, runId: string): boolean {
  const rec = readRunRecord(stateDir, runId);
  if (rec === null) return false;
  return rec.status === "running" && Date.now() - (rec.updatedAt ?? 0) <= NOT_LIVE_AFTER_MS;
}

export async function startWebServer(rawOpts: WebServerOptions): Promise<WebServerHandle> {
  // An empty token is no token: `?token=` must never match it (#212 review).
  const opts: WebServerOptions = rawOpts.token === "" ? (({ token: _empty, ...rest }) => rest)(rawOpts) : rawOpts;
  // createRunEventHub() takes no source param, so a configured source is
  // injected through the class constructor; passing undefined selects the
  // historical FsRunSource default (behavior identical to pre-0.8.0).
  const hub = new RunEventHub(opts.stateDir, opts.runSource);
  const listWindow = opts.listWindow;
  /** #202: page one plus the transcript backfill progress, when there is one. */
  const windowView = (records: RunRecord[]) => {
    const win = windowRuns(records, listWindow!);
    const scan = hub.scanProgress();
    return scan === undefined ? win : { ...win, scan };
  };
  if (listWindow !== undefined) hub.setRunsView(windowView);

  /** True when the current source reports this run as external — no local
   *  process exists to attach a PTY to. Checked against the source snapshot
   *  (not the fs-only readRunRecord) so external records are covered. */
  function isExternalRun(runId: string): boolean {
    const rec = hub.snapshotRuns().find((r) => r.runId === runId);
    // Imported (#25) runs are past transcripts: no local process either.
    return rec?.source === "external" || rec?.source === "imported";
  }

  const tailers = new Set<ReturnType<typeof setInterval>>();
  const ownsPty = opts.ptyManager === undefined;
  const ptyManager = opts.ptyManager ?? new PtyManager();

  const sockets = new Set<DashSocket>();
  const topics = new Map<string, Set<DashSocket>>();

  const publisher: WsPublisher = {
    publish(topic: string, data: string): void {
      const subs = topics.get(topic);
      if (subs === undefined) return;
      for (const ms of subs) safeSend(ms.ws, data);
    },
  };
  hub.attach(publisher);

  function subscribe(ms: DashSocket, topic: string): void {
    ms.topics.add(topic);
    let subs = topics.get(topic);
    if (subs === undefined) {
      subs = new Set();
      topics.set(topic, subs);
    }
    subs.add(ms);
  }

  function detachPtySocket(ms: DashSocket): void {
    const data = ms.data as PtySocketData;
    data.closed = true;
    data.offData?.();
    data.offExit?.();
    data.offData = null;
    data.offExit = null;
  }

  function openPtySocket(ms: DashSocket): void {
    const data = ms.data as PtySocketData;
    const sessionId = data.sessionId;
    const info = ptyManager.get(sessionId);
    if (info === null) {
      safeSend(ms.ws, JSON.stringify({ type: "exit", exitCode: null }));
      ms.ws.close();
      return;
    }
    const back = ptyManager.scrollback(sessionId);
    if (back.length > 0) safeSend(ms.ws, back);
    if (!info.alive) {
      data.closed = true;
      safeSend(ms.ws, JSON.stringify({ type: "exit", exitCode: info.exitCode ?? null }));
      ms.ws.close();
      return;
    }
    data.offData = ptyManager.onData(sessionId, (chunk) => {
      if (!data.closed) safeSend(ms.ws, chunk);
    });
    data.offExit = ptyManager.onExit(sessionId, (exitCode) => {
      if (data.closed) return;
      detachPtySocket(ms);
      safeSend(ms.ws, JSON.stringify({ type: "exit", exitCode }));
      ms.ws.close();
    });
  }

  function openLivePtySocket(ms: DashSocket): void {
    const data = ms.data as LivePtySocketData;
    void connectLive(data.socket, {
      // The hello comes first: a socket owned by another run (a stale or
      // forged entry) is refused before any of its output reaches the pane.
      onHello: (h) => {
        if (data.closed || h.runId === data.runId) return;
        data.closed = true;
        data.client?.close();
        safeSend(ms.ws, JSON.stringify({ type: "exit", exitCode: null }));
        ms.ws.close();
      },
      // The first frame is always the scrollback resync (term-pane resets on it).
      onScrollback: (d) => {
        if (!data.closed) safeSend(ms.ws, d);
      },
      onOut: (d) => {
        if (!data.closed) safeSend(ms.ws, d);
      },
      onExit: (exitCode) => {
        if (data.closed) return;
        data.closed = true;
        safeSend(ms.ws, JSON.stringify({ type: "exit", exitCode }));
        ms.ws.close();
      },
      onClose: () => {
        if (data.closed) return;
        data.closed = true;
        safeSend(ms.ws, JSON.stringify({ type: "exit", exitCode: null }));
        ms.ws.close();
      },
    }).then(
      (client) => {
        if (data.closed) {
          client.close();
          return;
        }
        data.client = client;
        // Keys typed while the socket was connecting, in order.
        data.pending.drain((msg) => handleLivePtyMessage(ms, msg));
      },
      () => {
        data.closed = true;
        safeSend(ms.ws, JSON.stringify({ type: "exit", exitCode: null }));
        ms.ws.close();
      },
    );
  }

  function handleLivePtyMessage(ms: DashSocket, msg: string): void {
    const data = ms.data as LivePtySocketData;
    if (data.client === null) {
      // Not connected yet: hold the message (bounded) rather than drop it.
      if (!data.closed) data.pending.hold(msg);
      return;
    }
    if (msg.startsWith("{")) {
      try {
        const ctrl = JSON.parse(msg) as { type?: unknown; cols?: unknown; rows?: unknown };
        if (ctrl !== null && typeof ctrl === "object" && ctrl.type === "resize") {
          const cols = Number(ctrl.cols);
          const rows = Number(ctrl.rows);
          if (Number.isInteger(cols) && cols > 0 && Number.isInteger(rows) && rows > 0) data.client.resize(cols, rows);
          return;
        }
      } catch {
        // not a control frame; raw keystrokes below
      }
    }
    data.client.input(msg);
  }

  function handlePtyMessage(ms: DashSocket, msg: string): void {
    const data = ms.data as PtySocketData;
    if (msg.startsWith("{")) {
      try {
        const ctrl = JSON.parse(msg) as { type?: unknown; cols?: unknown; rows?: unknown };
        if (ctrl !== null && typeof ctrl === "object" && ctrl.type === "resize") {
          const cols = Number(ctrl.cols);
          const rows = Number(ctrl.rows);
          if (Number.isInteger(cols) && cols > 0 && Number.isInteger(rows) && rows > 0) {
            ptyManager.resize(data.sessionId, cols, rows);
          }
          return;
        }
      } catch {
        // not a control frame; treat as raw keystrokes below
      }
    }
    ptyManager.write(data.sessionId, msg);
  }

  function sendEnd(ms: DashSocket): void {
    const data = ms.data as RunSocketData;
    if (data.ended) return;
    data.ended = true;
    if (data.tailer !== null) {
      clearInterval(data.tailer);
      tailers.delete(data.tailer);
      data.tailer = null;
    }
    safeSend(ms.ws, JSON.stringify({ type: "end" }));
  }

  async function sendBacklogAndTail(ms: DashSocket, rec: RunRecord | null): Promise<void> {
    const data = ms.data as RunSocketData;
    const runId = data.runId;
    const events = await hub.readTranscript(runId);
    let sent = events.length;
    const pricer = createPricer();
    // One stateful context meter per socket, fed every event exactly once in
    // transcript order: the backlog first, then each tick's new tail.
    const annotator = createFrameAnnotator({
      agent: rec?.agent,
      ...(rec?.usage?.context?.model !== undefined ? { requestedModel: rec.usage.context.model } : {}),
    });
    safeSend(
      ms.ws,
      JSON.stringify({ type: "backlog", events: events.map((ev) => backlogEvent(ev, pricer, annotator)) }),
    );
    if (!isRunLive(opts.stateDir, runId)) {
      sendEnd(ms);
      return;
    }
    const tick = async (): Promise<void> => {
      const now = await hub.readTranscript(runId);
      if (now.length > sent) {
        for (const ev of now.slice(sent)) {
          // Every new event goes out with its FULL structure attached; the
          // feed client renders from structure and decides what is visible.
          // `text` stays on the envelope for the legacy text-only consumers
          // (grid/trio) until they migrate to HarnessFeed.
          const event = backlogEvent(ev, pricer, annotator);
          safeSend(
            ms.ws,
            JSON.stringify({ type: "event", ...(event.text === undefined ? {} : { text: event.text }), event }),
          );
        }
        sent = now.length;
      }
      if (!isRunLive(opts.stateDir, runId)) sendEnd(ms);
    };
    data.tailer = setInterval(() => {
      void tick();
    }, TAIL_INTERVAL_MS);
    tailers.add(data.tailer);
  }

  function onSocketOpen(ms: DashSocket): void {
    if (ms.data.mode === "livepty") {
      openLivePtySocket(ms);
      return;
    }
    if (ms.data.mode === "pty") {
      openPtySocket(ms);
      return;
    }
    if (ms.data.mode === "runs") {
      subscribe(ms, RUNS_TOPIC);
      safeSend(ms.ws, JSON.stringify(hub.runsMessage()));
      return;
    }
    subscribe(ms, RUN_TOPIC_PREFIX + ms.data.runId);
    const rec = readRunRecord(opts.stateDir, ms.data.runId);
    if (rec !== null) {
      safeSend(ms.ws, JSON.stringify({ type: "record", record: rec }));
    }
    void sendBacklogAndTail(ms, rec);
  }

  function onSocketClose(ms: DashSocket): void {
    sockets.delete(ms);
    for (const topic of ms.topics) {
      const subs = topics.get(topic);
      if (subs === undefined) continue;
      subs.delete(ms);
      if (subs.size === 0) topics.delete(topic);
    }
    if (ms.data.mode === "pty") {
      detachPtySocket(ms);
      return;
    }
    if (ms.data.mode === "livepty") {
      // Closing a browser pane detaches; the run keeps going.
      ms.data.closed = true;
      ms.data.client?.close();
      ms.data.client = null;
      return;
    }
    if (ms.data.mode === "run" && ms.data.tailer !== null) {
      clearInterval(ms.data.tailer);
      tailers.delete(ms.data.tailer);
      ms.data.tailer = null;
    }
  }

  // ------- shared route resolution for plain HTTP and upgrade requests ----

  /** Resolve a /ws-family GET to its socket data, or a plain HTTP response
   *  status/body when the request must NOT be upgraded (auth failure, bad
   *  params, unknown session, missing Upgrade header). */
  function resolveWsRoute(
    req: IncomingMessage,
    pathname: string,
    url: URL,
  ): { data: WsData } | { reject: { status: number; message: string } } {
    const ptyWs = PTY_WS_ROUTE.exec(pathname);
    if (ptyWs !== null) {
      // Typing into a PTY (a spawned session or a live run) is as privileged as spawning one:
      // fail closed with no token, else ?token=, Bearer or the token cookie.
      if (opts.token === undefined) return { reject: { status: 403, message: PRIVILEGED_NEEDS_TOKEN } };
      if (!authed(req, url)) return { reject: { status: 401, message: "unauthorized" } };
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(ptyWs[1] as string);
      } catch {
        sessionId = ptyWs[1] as string;
      }
      if (sessionId.startsWith(RUN_PTY_PREFIX)) {
        const runId = sessionId.slice(RUN_PTY_PREFIX.length);
        const live = readLiveInfo(opts.stateDir, runId);
        if (live === null) return { reject: { status: 404, message: `run ${runId} has no live PTY` } };
        return { data: { mode: "livepty", runId, socket: live.socket, client: null, closed: false, pending: new PendingInput(LIVE_PENDING_MAX) } };
      }
      const info = ptyManager.get(sessionId);
      if (info === null) return { reject: { status: 404, message: "not found" } };
      if (info.runId !== undefined && isExternalRun(info.runId)) {
        return { reject: { status: 409, message: `run ${info.runId} is external — no local PTY exists` } };
      }
      return { data: { mode: "pty", sessionId, offData: null, offExit: null, closed: false } };
    }

    if (pathname === "/ws") {
      if (opts.token !== undefined && !authed(req, url)) {
        return { reject: { status: 401, message: "unauthorized" } };
      }
      const runsMode = url.searchParams.get("runs") === "1";
      const runId = url.searchParams.get("runId");
      if (runsMode) {
        return { data: { mode: "runs" } };
      }
      if (runId !== null && runId.length > 0) {
        if (readRunRecord(opts.stateDir, runId) === null) return { reject: { status: 404, message: "not found" } };
        return { data: { mode: "run", runId, tailer: null, ended: false } };
      }
      return { reject: { status: 400, message: "missing runs or runId param" } };
    }

    return { reject: { status: 404, message: "not found" } };
  }

  const requestHandler = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        const pathname = url.pathname;
        const get = req.method === "GET";

        // Every route: refuse cross-site and DNS-rebinding requests, and non-JSON API writes
        // (src/web/request-guard.ts). Native clients send no Origin and a loopback Host.
        const refused = checkHostOrigin(req, { host: opts.host, port: boundPort() }) ?? checkJsonBody(req, pathname);
        if (refused !== null) return jsonError(res, refused.status, refused.message);
        // A valid ?token= (the URL `ach web` prints) earns the HttpOnly, SameSite=Strict token
        // cookie, so the page's own fetch/EventSource/WebSocket calls authenticate without it.
        if (queryHasToken(url, opts.token)) res.setHeader("set-cookie", tokenCookie(boundPort(), opts.token as string));

        if (get && (pathname === "/" || pathname === "/index.html")) {
          const page = await readAsset("index.html");
          if (page === null) return notFound(res);
          return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
        }

        if (get && pathname === "/term-pane.html") {
          const page = await readAsset("term-pane.html");
          if (page === null) return notFound(res);
          return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
        }

        if (get && pathname === "/feed.js") {
          const script = await readAsset("feed.js");
          if (script === null) return notFound(res);
          return res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(script);
        }

        if (get && pathname === "/grid") {
          const page = await readAsset("grid.html");
          if (page === null) return notFound(res);
          return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
        }

        if (get && pathname === "/compare") {
          const page = await readAsset("compare.html");
          if (page === null) return notFound(res);
          return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
        }

        // #204/#205: desks Web API (src/web/desks-api.ts owns every /api/desks route).
        if (pathname === "/api/desks" || pathname.startsWith("/api/desks/")) {
          if (await handleDesksApi(req, res, url, { stateDir: opts.stateDir, port: boundPort(), ...(opts.token !== undefined ? { token: opts.token } : {}) })) return;
        }

        if (get && pathname === "/desks") {
          const page = await readAsset("desks.html");
          if (page === null) return notFound(res);
          return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
        }

        if (get && pathname === "/trio") {
          const page = await readAsset("trio.html");
          if (page === null) return notFound(res);
          return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
        }

        if (get && pathname.startsWith("/vendor/")) {
          const raw = pathname.slice("/vendor/".length);
          if (raw.includes("..")) return jsonError(res, 400, "bad path");
          let rel: string;
          try {
            rel = decodeURIComponent(raw);
          } catch {
            return jsonError(res, 400, "bad path");
          }
          if (rel.includes("..") || rel.startsWith("/")) return jsonError(res, 400, "bad path");
          const asset = await readAsset(`vendor/${rel}`);
          if (asset === null) return notFound(res);
          return res.writeHead(200, { "content-type": vendorContentType(rel) }).end(asset);
        }

        // Queue panel (#115). Unlike /api/runs this IS token-gated when a token
        // is configured: queue state carries plan paths and working directories.
        if (get && (pathname === "/api/queues" || pathname === "/queues")) {
          if (opts.token !== undefined && !authed(req, url)) return jsonError(res, 401, "unauthorized");
          const queues = collectQueueViews(opts.stateDir);
          if (pathname === "/api/queues") return sendJson(res, 200, { queues });
          return res
            .writeHead(200, { "content-type": "text/html; charset=utf-8" })
            .end(renderQueuesPage(queues, opts.token !== undefined ? { token: opts.token } : {}));
        }

        if (get && pathname === "/api/runs") {
          // #68: no filter params => the historical `{records}` snapshot, byte for byte.
          const parsed = parseRunFilter(url.searchParams);
          if (!parsed.ok) return jsonError(res, 400, parsed.error);
          if (!parsed.active) {
            if (listWindow === undefined) return sendJson(res, 200, { records: hub.snapshotRuns() });
            // #198: page one of the window; older pages via ?order=newest&offset=.
            const win = windowView(hub.snapshotRuns());
            res.setHeader("x-total-count", String(win.total));
            return sendJson(res, 200, win);
          }
          const page = await applyRunFilter(hub.snapshotRuns(), parsed.filter, {
            readEvents: async (r) => readTranscriptHead(opts.stateDir, r),
          });
          if (listWindow !== undefined) page.records = page.records.map(slimRunRecord);
          res.setHeader("x-total-count", String(page.total));
          return sendJson(res, 200, page);
        }

        // #198: one full record by id (list views carry slim records and only
        // a window of them), from the source snapshot so transcript and
        // external rows resolve too.
        const runRoute = RUN_ROUTE.exec(pathname);
        if (get && runRoute !== null) {
          let runId: string;
          try {
            runId = decodeURIComponent(runRoute[1] as string);
          } catch {
            return jsonError(res, 400, "bad run id");
          }
          const found = hub.snapshotRuns().find((r) => r.runId === runId);
          if (found === undefined) return notFound(res);
          return sendJson(res, 200, { record: found });
        }

        // Compare rollup (spec §6.1). Sits under the same access rule as
        // /api/runs above: the JSON API is unauthenticated — the token only
        // gates the /ws family (see resolveWsRoute).
        if (get && pathname === "/api/compare") {
          const rawBy = url.searchParams.get("by");
          const keys = rawBy === null ? [] : rawBy.split(",");
          if (keys.some((k) => !isCompareGroupKey(k))) {
            return jsonError(
              res,
              400,
              `by must be a comma list of: ${[...COMPARE_GROUP_KEYS, ...Object.keys(COMPARE_GROUP_ALIASES)].join(", ")}`,
            );
          }
          const groupBy = resolveCompareGroupBy(keys);
          return sendJson(res, 200, { groupBy, rows: computeCompareRows(hub.snapshotRuns(), groupBy) });
        }

        // Global stats (#94): pure rollup over the in-memory hub snapshot.
        // Same access rule as /api/runs and /api/compare (unauthenticated JSON).
        if (get && pathname === "/api/stats") {
          const w = url.searchParams.get("window") ?? "all";
          if (!(STATS_WINDOWS as readonly string[]).includes(w)) {
            return jsonError(res, 400, `window must be one of: ${STATS_WINDOWS.join(", ")}`);
          }
          const now = Date.now();
          return sendJson(res, 200, {
            ...computeGlobalStats(hub.snapshotRuns(), now, windowSinceMs(w as StatsWindow, now), w as StatsWindow),
            // #202: totals cover only the transcripts indexed so far until complete.
            ...(hub.scanProgress() === undefined ? {} : { transcriptScan: hub.scanProgress() }),
            // #40: bundled price snapshot provenance (date, model count, staleness).
            pricing: createPricer().meta?.() ?? pricingMeta(),
          });
        }

        // Liveness probe for orchestrators. Auth policy matches /api/runs
        // (open HTTP surface; the token only gates /ws-family routes).
        if (get && pathname === "/health") {
          return sendJson(res, 200, {
            ok: true,
            source: opts.sourceUrl ?? null,
            sourceHealthy: opts.runSource?.health?.().healthy ?? null,
            // #202: only for sources that index transcripts.
            ...(hub.scanProgress() === undefined ? {} : { transcriptScan: hub.scanProgress() }),
          });
        }

        const runAction = RUN_ACTION_ROUTE.exec(pathname);
        if (get && runAction !== null) {
          let runId: string;
          let action: string;
          try {
            runId = decodeURIComponent(runAction[1] as string);
            action = decodeURIComponent(runAction[2] as string);
          } catch {
            runId = runAction[1] as string;
            action = runAction[2] as string;
          }
          const rec = readRunRecord(opts.stateDir, runId);
          if (rec === null) return notFound(res);
          const events = await hub.readTranscript(runId);
          if (action === "cast") {
            // #195: an interactive run recorded its real TUI; serve that.
            const tuiCast = /^[A-Za-z0-9._-]+$/.test(runId) ? joinPath(opts.stateDir, "casts", `${runId}.cast`) : "";
            if (tuiCast !== "" && existsSync(tuiCast)) {
              return res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(readFileSync(tuiCast, "utf8"));
            }
            const body = eventsToAsciicast(events, { title: runId });
            return res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(body);
          }
          if (action === "observability") {
            return sendJson(res, 200, deriveRunObservability(events, rec.usage?.credits, compositionInput(rec, hub.snapshotRuns()), createPricer()));
          }
          return notFound(res);
        }

        // #195: interactive runs' own PTYs. Token-gated like /api/queues
        // (entries carry working directories).
        if (pathname === "/api/live" || LIVE_ROUTE.test(pathname)) {
          // Reads are gated when a token is configured; continue (releases a step of the run)
          // is privileged and fails closed without one.
          if (opts.token === undefined) {
            if (LIVE_ROUTE.exec(pathname)?.[2] === "continue") return jsonError(res, 403, PRIVILEGED_NEEDS_TOKEN);
          } else if (!authed(req, url)) return jsonError(res, 401, "unauthorized");
          if (pathname === "/api/live") {
            if (!get) return notFound(res);
            return sendJson(res, 200, { live: await listConfirmedLiveRuns(opts.stateDir) });
          }
          const m = LIVE_ROUTE.exec(pathname)!;
          let runId: string;
          try {
            runId = decodeURIComponent(m[1] as string);
          } catch {
            runId = m[1] as string;
          }
          const live = readLiveInfo(opts.stateDir, runId);
          if (live === null) return jsonError(res, 404, `run ${runId} has no live PTY`);
          if (m[2] === "continue" ? req.method !== "POST" : !get) return notFound(res);
          // Only the owner answers with its own run id; a stale entry (crashed
          // owner, reused pid, another run's socket) is neither attachable nor
          // allowed to release a step.
          let hello;
          try {
            hello = await probeLive(live.socket);
          } catch {
            hello = null;
          }
          if (hello === null || hello.runId !== live.runId) return jsonError(res, 404, `run ${runId} has no live PTY`);
          if (m[2] === "continue") {
            await continueLive(live.socket);
            return sendJson(res, 200, { ok: true });
          }
          return sendJson(res, 200, { ...live, ptyId: RUN_PTY_PREFIX + runId, steps: hello.steps });
        }

        // POST /api/pty spawns any command: token-gated like the rest of the API (the whole
        // /api/pty family, list and kill included). Fail closed: with no token configured the
        // family is refused outright, since loopback alone does not stop another local process
        // or OS user from spawning commands as this user.
        if (pathname === "/api/pty" || pathname.startsWith("/api/pty/")) {
          if (opts.token === undefined) return jsonError(res, 403, PRIVILEGED_NEEDS_TOKEN);
          if (!authed(req, url)) return jsonError(res, 401, "unauthorized");
        }

        if (pathname === "/api/pty") {
          if (get) return sendJson(res, 200, { sessions: ptyManager.list() });
          if (req.method !== "POST") return notFound(res);
          let body: unknown;
          try {
            body = JSON.parse(await readBody(req));
          } catch {
            return jsonError(res, 400, "invalid JSON body");
          }
          const b = body as Record<string, unknown>;
          if (typeof b.command !== "string" || b.command.length === 0) {
            return jsonError(res, 400, "command must be a non-empty string");
          }
          if (b.args !== undefined && (!Array.isArray(b.args) || !b.args.every((a) => typeof a === "string"))) {
            return jsonError(res, 400, "args must be an array of strings");
          }
          if (b.cwd !== undefined && typeof b.cwd !== "string") return jsonError(res, 400, "cwd must be a string");
          if (b.cols !== undefined && (!Number.isInteger(b.cols) || (b.cols as number) < 1)) {
            return jsonError(res, 400, "cols must be a positive integer");
          }
          if (b.rows !== undefined && (!Number.isInteger(b.rows) || (b.rows as number) < 1)) {
            return jsonError(res, 400, "rows must be a positive integer");
          }
      if (b.runId !== undefined && typeof b.runId !== "string") {
            return jsonError(res, 400, "runId must be a string");
          }
          if (typeof b.runId === "string" && isExternalRun(b.runId)) {
            return jsonError(res, 409, `run ${b.runId} is external — no local PTY exists`);
          }
          try {
            const info = await ptyManager.spawn({
              command: b.command,
              args: b.args as string[] | undefined,
              cwd: b.cwd as string | undefined,
              cols: b.cols as number | undefined,
              rows: b.rows as number | undefined,
              runId: b.runId as string | undefined,
            });
            return sendJson(res, 201, info);
          } catch (err) {
            return jsonError(res, 400, `spawn failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        const ptyKill = PTY_KILL_ROUTE.exec(pathname);
        if (ptyKill !== null && req.method === "POST") {
          let sessionId: string;
          try {
            sessionId = decodeURIComponent(ptyKill[1] as string);
          } catch {
            sessionId = ptyKill[1] as string;
          }
          if (!ptyManager.kill(sessionId)) return notFound(res);
          return sendJson(res, 200, { ok: true });
        }

        if (pathname === "/ws" || PTY_WS_ROUTE.test(pathname)) {
          // Non-upgrade GETs resolve the same route table so probes get the
          // right status (401/404/400); a well-formed request without an
          // Upgrade header lands here as "upgrade failed" 400.
          if (!get) return notFound(res);
          const resolved = resolveWsRoute(req, pathname, url);
          if ("reject" in resolved) return jsonError(res, resolved.reject.status, resolved.reject.message);
          return jsonError(res, 400, "upgrade failed");
        }

        return notFound(res);
      } catch (err) {
        process.stderr.write(`web: request handler error: ${err instanceof Error ? err.message : String(err)}\n`);
        if (!res.headersSent) jsonError(res, 500, "internal error");
        else res.end();
      }
    })();
  };

  // ---------------------------- websocket lane ----------------------------

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  /** Wire one accepted websocket: events, bookkeeping, then open. */
  function acceptSocket(ws: WsSocket, data: WsData): void {
    const ms: DashSocket = { ws, data, alive: true, topics: new Set() };
    sockets.add(ms);
    ws.on("pong", () => {
      ms.alive = true;
    });
    ws.on("message", (msg: RawData) => {
      if (ms.data.mode === "pty") handlePtyMessage(ms, rawToString(msg));
      else if (ms.data.mode === "livepty") handleLivePtyMessage(ms, rawToString(msg));
      // dashboard clients never send frames; nothing to do
    });
    ws.on("close", () => onSocketClose(ms));
    ws.on("error", () => {
      // socket-level failure; close handler does the bookkeeping
    });
    onSocketOpen(ms);
  }

  const httpServer = createServer(requestHandler);
  /** The port the server really listens on (opts.port may be 0). */
  const boundPort = (): number => (httpServer.address() as AddressInfo | null)?.port ?? opts.port;
  /** ?token=, Bearer, or this port's token cookie (src/web/auth.ts). */
  function authed(req: IncomingMessage, url: URL): boolean {
    return requestHasToken(req, url, opts.token, boundPort());
  }

  /** Answer a rejected upgrade with a plain HTTP status, then drop the
   *  socket so the client sees an error instead of a hang. */
  function rejectUpgrade(socket: Socket, status: number, message: string): void {
    const reason =
      status === 401
        ? "Unauthorized"
        : status === 403
          ? "Forbidden"
          : status === 404
            ? "Not Found"
            : status === 400
              ? "Bad Request"
              : status === 421
                ? "Misdirected Request"
                : "Error";
    const body = JSON.stringify({ error: message });
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\n` +
        "content-type: application/json\r\n" +
        `content-length: ${Buffer.byteLength(body)}\r\n` +
        "connection: close\r\n\r\n" +
        body,
    );
    socket.destroy();
  }

  httpServer.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    void (async () => {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://localhost");
      } catch {
        rejectUpgrade(socket, 404, "not found");
        return;
      }
      const pathname = url.pathname;
      // Browsers never same-origin-check a WebSocket: the Origin/Host guard is the only gate.
      const refused = checkHostOrigin(req, { host: opts.host, port: boundPort() });
      if (refused !== null) {
        rejectUpgrade(socket, refused.status, refused.message);
        return;
      }
      if (req.method !== "GET" || (pathname !== "/ws" && !PTY_WS_ROUTE.test(pathname))) {
        rejectUpgrade(socket, 404, "not found");
        return;
      }
      const resolved = resolveWsRoute(req, pathname, url);
      if ("reject" in resolved) {
        rejectUpgrade(socket, resolved.reject.status, resolved.reject.message);
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        acceptSocket(ws, resolved.data);
      });
    })();
  });

  // Keepalive ping replaces Bun.serve's idleTimeout: browsers answer pings
  // automatically, so live dashboards stay connected and dead peers are
  // terminated within two heartbeat rounds.
  const heartbeat = setInterval(() => {
    for (const ms of sockets) {
      if (!ms.alive) {
        ms.ws.terminate();
        continue;
      }
      ms.alive = false;
      try {
        ms.ws.ping();
      } catch {
        // already dead; terminate next round
      }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  // Track open TCP sockets for forceful teardown in close().
  const httpSockets = new Set<Socket>();
  httpServer.on("connection", (socket: Socket) => {
    httpSockets.add(socket);
    socket.on("close", () => httpSockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    httpServer.once("error", onError);
    httpServer.listen(opts.port, opts.host, () => {
      httpServer.off("error", onError);
      resolve();
    });
  });

  hub.watchRegistry();

  let closed = false;
  return {
    port: (httpServer.address() as AddressInfo).port,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      hub.close();
      for (const t of tailers) clearInterval(t);
      tailers.clear();
      if (ownsPty) ptyManager.dispose();
      for (const ms of sockets) {
        try {
          ms.ws.close(1001, "server shutdown");
        } catch {
          // already dead
        }
      }
      sockets.clear();
      topics.clear();
      // Bound the teardown wait the way the Bun path did: never hang the
      // process on a socket that refuses to drain.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2000);
        timer.unref();
        const done = (): void => {
          clearTimeout(timer);
          resolve();
        };
        let pending = 2;
        const step = (): void => {
          if (--pending === 0) done();
        };
        wss.close(step);
        httpServer.close(() => {
          for (const s of httpSockets) s.destroy();
          httpSockets.clear();
          step();
        });
      });
    },
  };
}
