// Incremental JSONL readers for pages that poll a growing file. JsonlTail
// follows any JSONL file by byte offset (the desks stream); RunTranscriptTail
// builds on it for the live run page.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { unchainedLines } from "../core/hash-chain.ts";
import { resolveRawTranscript, RunRecordReader, type RunRecord } from "../core/registry.ts";
import type { AgentEvent } from "../core/types.ts";

/** One read takes at most this much, so a long first read never needs one huge buffer. */
const READ_CHUNK = 16 * 1024 * 1024;
const EMPTY = Buffer.alloc(0);
/** Bytes before the offset kept to tell an append from a rewrite. */
const ANCHOR = 256;

/** Byte-offset tail of a JSONL file: starts at EOF (or at 0 with `fromStart`), carries a torn last line, restarts when the file shrinks. */
export class JsonlTail {
  private offset: number;
  private rest: Buffer = EMPTY;
  private anchor: Buffer = EMPTY;
  /** Times the file shrank and was started over. */
  restarts = 0;
  /** Bytes read over this tail's life (tests assert that a quiet file costs none). */
  bytesRead = 0;
  constructor(private readonly file: string, fromStart = false) {
    this.offset = fromStart ? 0 : sizeOf(file);
  }

  /** True when the bytes just before the offset are not the ones read there: the file was rewritten, not appended to. Null when it can't be read now. */
  rewritten(): boolean | null {
    if (this.anchor.length === 0) return false;
    let fd: number | undefined;
    try {
      fd = openSync(this.file, "r");
      const now = Buffer.alloc(this.anchor.length);
      const got = readSync(fd, now, 0, now.length, this.offset - now.length);
      this.bytesRead += got;
      return got < now.length || !now.equals(this.anchor);
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** Every complete line since the last call, untrimmed. */
  readLines(): string[] {
    const size = sizeOf(this.file);
    if (size < this.offset) {
      this.offset = 0;
      this.rest = EMPTY;
      this.anchor = EMPTY;
      this.restarts++;
    }
    const out: string[] = [];
    if (size === this.offset) return out;
    let fd: number | undefined;
    try {
      fd = openSync(this.file, "r");
      while (this.offset < size) {
        const buf = Buffer.alloc(Math.min(READ_CHUNK, size - this.offset));
        const got = readSync(fd, buf, 0, buf.length, this.offset);
        if (got === 0) break;
        this.offset += got;
        this.bytesRead += got;
        const chunk = buf.subarray(0, got);
        this.anchor = Buffer.concat([this.anchor, chunk.subarray(-ANCHOR)]).subarray(-ANCHOR);
        this.take(chunk, out);
      }
    } catch {
      /* unreadable now: the next call goes on from the same offset */
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return out;
  }

  /** The unfinished last line, "" when the file ends in a newline. */
  tornLine(): string {
    return this.rest.toString("utf8");
  }

  read(): unknown[] {
    const out: unknown[] = [];
    for (const raw of this.readLines()) {
      const line = raw.trim();
      if (line === "") continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* malformed line: skip */
      }
    }
    return out;
  }

  private take(chunk: Buffer, out: string[]): void {
    let start = 0;
    let nl = chunk.indexOf(0x0a);
    if (nl >= 0 && this.rest.length > 0) {
      out.push(Buffer.concat([this.rest, chunk.subarray(0, nl)]).toString("utf8"));
      this.rest = EMPTY;
      start = nl + 1;
      nl = chunk.indexOf(0x0a, start);
    }
    for (; nl >= 0; start = nl + 1, nl = chunk.indexOf(0x0a, start)) out.push(chunk.toString("utf8", start, nl));
    // A copy, so the carried piece does not keep the whole chunk in memory.
    if (start < chunk.length) this.rest = Buffer.concat([this.rest, chunk.subarray(start)]);
  }
}

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/** Which file a path names now (a replaced file gets a new id), and a stamp that moves with each write. */
function fileState(file: string): { id: string; stamp: string } | null {
  try {
    const st = statSync(file);
    return { id: `${st.dev}:${st.ino}`, stamp: `${st.size}:${st.mtimeMs}:${st.ctimeMs}` };
  } catch {
    return null;
  }
}

/**
 * A run's events as RunEventHub.readTranscript returns them, handed out once
 * each: the first next() gives everything so far, a later one only what is new,
 * and reads only new bytes. A transcript that is rewritten, replaced or moved is
 * read again from its start, and the events already handed out are counted
 * past, never repeated.
 */
export class RunTranscriptTail {
  private readonly records: RunRecordReader;
  private tail: JsonlTail | null = null;
  private source = "";
  private stamp = "";
  private earlierBytes = 0;
  /** Events in the complete lines read so far. */
  private seen = 0;
  /** Events handed out. */
  private sent = 0;

  constructor(private readonly stateDir: string, private readonly runId: string) {
    this.records = new RunRecordReader(stateDir);
  }

  /** Transcript bytes read since the page opened, over every reader it needed. */
  get bytesRead(): number {
    return this.earlierBytes + (this.tail?.bytesRead ?? 0);
  }

  /** The record is read first: when it says the run is over, the events read after it are all of them. */
  next(): { record: RunRecord | null; events: AgentEvent[] } {
    const record = this.records.read(this.runId);
    const events: AgentEvent[] = [];
    if (record === null) return { record, events };
    const file = resolveRawTranscript(this.stateDir, record);
    const state = fileState(file);
    if (state === null) return { record, events };
    const source = `${state.id}:${file}`;
    let fresh = this.tail === null || source !== this.source;
    if (!fresh && state.stamp !== this.stamp) {
      const rewritten = this.tail!.rewritten();
      if (rewritten === null) return { record, events }; // the stamp is not kept, so the next call checks again
      fresh = rewritten;
    }
    this.stamp = state.stamp;
    if (this.tail === null || fresh) {
      this.earlierBytes = this.bytesRead;
      this.tail = new JsonlTail(file, true);
      this.source = source;
      this.seen = 0;
    }
    const restarts = this.tail.restarts;
    const lines = this.tail.readLines();
    if (this.tail.restarts !== restarts) this.seen = 0;
    for (const line of lines) {
      for (const ev of parseEvents(line)) {
        this.seen++;
        this.hand(ev, this.seen, events);
      }
    }
    // A last line without its newline counts as soon as it parses.
    for (const ev of parseEvents(this.tail.tornLine())) this.hand(ev, this.seen + 1, events);
    return { record, events };
  }

  private hand(ev: AgentEvent, position: number, into: AgentEvent[]): void {
    if (position <= this.sent) return;
    this.sent = position;
    into.push(ev);
  }
}

/** The AgentEvents of transcript text; framing, the seal and half-written lines are left out. */
export function parseEvents(text: string): AgentEvent[] {
  const events: AgentEvent[] = [];
  for (const line of unchainedLines(text)) {
    try {
      events.push(JSON.parse(line) as AgentEvent);
    } catch {
      // partial/underway line from a live writer: skip, never throw
    }
  }
  return events;
}
