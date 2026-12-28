// Flush stdout/stderr before a forced process.exit (#128).
//
// When stdout is a pipe, writes can be asynchronous: `stream.write()` queues
// the bytes and returns false, and the stream emits 'drain' once the queue has
// reached the kernel. process.exit() does not wait for that queue, so a large
// payload (e.g. `ach dash --json --all | wc -c`) was cut off at the pipe
// buffer size (64 KiB in compiled binaries, 128 KiB from source under Bun).
//
// The old guard, an empty `write("", cb)`, is not enough on Bun: its callback
// fires before earlier queued bytes drain, and Bun reports writableLength 0 /
// writableNeedDrain false while bytes are still queued. The one signal both
// runtimes agree on is the write() return value plus the 'drain' event, so we
// record backpressure at write time and wait for 'drain' at exit time.

type Stdio = NodeJS.WriteStream;

const pending = new WeakMap<Stdio, boolean>();
const tracked = new WeakSet<Stdio>();

function defaultStreams(): Stdio[] {
  return [process.stdout, process.stderr];
}

/**
 * Wrap write() on each stream so a `false` return (backpressure) is remembered
 * until the stream emits 'drain'. Idempotent; call once at CLI start.
 */
export function trackStdioBackpressure(streams: Stdio[] = defaultStreams()): void {
  for (const stream of streams) {
    if (tracked.has(stream)) continue;
    tracked.add(stream);
    const original = stream.write;
    const wrapped = function (this: Stdio, ...args: unknown[]): boolean {
      const ok = (original as (...a: unknown[]) => boolean).apply(this, args);
      if (!ok) pending.set(stream, true);
      return ok;
    };
    stream.write = wrapped as Stdio["write"];
    stream.on("drain", () => pending.set(stream, false));
  }
}

/** Streams that failed: nothing queued on them will ever drain. */
const broken = new WeakSet<Stdio>();

/** What SIGTERM does, for a command that cleans up on it. False: nothing listens. */
const stopAsAsked = (): boolean => process.emit("SIGTERM", "SIGTERM");

/** Whatever code the command ends with on its way out, it failed. */
const failAtExit = (): void => { process.once("exit", () => { process.exitCode = 1; }); };

/** The code the command chose, once it is only waiting for its output to go out. */
let chosenCode: number | undefined;
let readerGone = false;

/** Whoever read stdout closed it: nobody waits for a closing message. */
export const stdoutReaderGone = (): boolean => readerGone;

/**
 * Call once at CLI start. A reader that closes early (`ach ... --json | head -1`)
 * has what it wanted: end the command without a word, with its own exit code if
 * it was done. Any other write error, such as a full disk, is reported and fails
 * the command. One that cleans up on SIGTERM (watch, web, a foreground workflow
 * and its child processes) does so in both cases.
 */
export function handleStdioErrors({ stdout = process.stdout, stderr = process.stderr, exit = (code) => process.exit(code), stop = stopAsAsked, fail = failAtExit }: {
  stdout?: Stdio; stderr?: Stdio; exit?: (code: number) => void; stop?: () => boolean; fail?: () => void;
} = {}): void {
  let ended = false;
  const failed = (): void => {
    ended = true;
    fail();
    if (!stop()) exit(1);
  };
  stdout.on("error", (error: NodeJS.ErrnoException) => {
    broken.add(stdout);
    if (ended) return;
    if (error.code === "EPIPE") {
      ended = readerGone = true;
      // A command that has just printed its last line chooses its code first;
      // one that has just begun its work may only now listen for the stop.
      if (!stop()) setImmediate(() => { if (!stop()) exit(chosenCode ?? 0); });
      return;
    }
    stderr.write(`harness: cannot write the output: ${error.message}\n`);
    failed();
  });
  stderr.on("error", (error: NodeJS.ErrnoException) => {
    broken.add(stderr);
    // Nobody reads the messages; the output may still have a reader.
    if (error.code !== "EPIPE" && !ended) failed();
  });
}

function waitForDrain(stream: Stdio): Promise<void> {
  return new Promise<void>((resolve) => {
    if (broken.has(stream) || stream.destroyed || stream.writableEnded) return resolve();
    const needsDrain = pending.get(stream) === true || stream.writableNeedDrain === true;
    const done = (): void => {
      stream.off("drain", onDrain);
      stream.off("error", done);
      stream.off("close", done);
      resolve();
    };
    const onDrain = (): void => {
      // A write issued after the first false return can still be queued;
      // only stop once no backpressure remains.
      if (pending.get(stream) === true || stream.writableNeedDrain === true) return;
      done();
    };
    if (!needsDrain) return resolve();
    // Registered after the tracker's own 'drain' listener, so pending is
    // already cleared by the time onDrain runs.
    stream.on("drain", onDrain);
    stream.once("error", done);
    stream.once("close", done);
  }).then(() => new Promise<void>((resolve) => {
    // Belt and braces for Node: an empty write's callback runs after every
    // previously queued chunk has been handed to the OS.
    if (broken.has(stream) || stream.destroyed || stream.writableEnded) return resolve();
    try {
      stream.write("", () => resolve());
    } catch {
      resolve();
    }
  }));
}

/** Resolve once stdout and stderr have handed all queued bytes to the OS. */
export async function flushStdio(streams: Stdio[] = defaultStreams()): Promise<void> {
  await Promise.all(streams.map(waitForDrain));
}

/** Flush stdout/stderr, then process.exit(code). Use for every forced exit. */
export async function flushAndExit(code: number): Promise<never> {
  chosenCode = code;
  try {
    await flushStdio();
  } finally {
    process.exit(code);
  }
}
