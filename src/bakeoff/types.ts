// `ach bakeoff` (#281): shared types. Frozen interface between the engine
// (engine.ts), the measures (measure.ts), the blind review (blind.ts) and the
// page (page.ts). Change a field here only with every consumer in the same diff.
//
// A bakeoff runs methods x builders x runs against ONE frozen contract:
//   - method:  an SDLC method (bare, opsx, spec-kit, spec-kitty, ...) = an init
//              step run inside the cell checkout + a prompt preamble.
//   - builder: an agent host + model + effort (claude opus, codex sol, ...).
//   - run:     a repeat index, 1-based.
// Every cell is a fresh clone of a bakeoff-owned mirror at the plan's base SHA,
// so no cell shares a git dir with the user's checkout or another cell.

import type { EffortLevel } from "../core/types.ts";

export type MethodId = string;
export type BuilderId = string;
/** `<method>:<builder>:run<N>`, N 1-based. */
export type CellId = string;

export interface MethodSpec {
  id: MethodId;
  label?: string;
  /** Pinned tool version shown on the page (e.g. "spec-kit v1.4.5"). */
  version?: string;
  /** Shell command whose stdout (trimmed, first line) is the RESOLVED version, run once at matrix start. */
  versionCmd?: string;
  /**
   * Shell (/bin/sh -c) run in the cell checkout BEFORE the builder starts, with
   * HOME=<cell>/home (isolated: global installers land there, not in the real
   * HOME), BAKEOFF_CELL_DIR, BAKEOFF_CELL_HOME, BAKEOFF_CELL_BIN (a dir put first
   * on the builder's PATH, for CLI shims), BAKEOFF_BUILDER_AGENT (claude|codex|...).
   * Non-zero exit = cell outcome "error" (no retry: init is deterministic).
   */
  init?: string;
  /** Text placed before the contract prompt. "" for bare. */
  preamble: string;
  /** Paths (relative to the cell checkout) excluded from the blind diff: method artifacts. */
  traceGlobs?: string[];
  /** Case-insensitive regex sources redacted to `[redacted]` in the blind diff. */
  traceWords?: string[];
  /** Name prefixes of skills / slash commands this method installs (e.g. "speckit", "spec-kitty", "spk-", "opsx").
   *  Seeing ANOTHER method's marker in a cell fails the cell as "contaminated". */
  markers?: string[];
}

export interface BuilderSpec {
  id: BuilderId;
  /** ach agent name: claude | codex | null | ... (custom only via agents.d descriptor). */
  agent: string;
  model?: string;
  effort?: EffortLevel;
  extraArgs?: string[];
  env?: Record<string, string>;
}

export interface ContractSpec {
  /** GitHub issue number of the task, shown on the page. */
  issue?: number;
  title: string;
  /** File holding the frozen contract text given to every builder (absolute, or relative to the plan file). */
  promptFile: string;
  /**
   * Hidden acceptance command (/bin/sh -c), run with cwd = the plan file's dir and env
   * BAKEOFF_CELL_DIR=<cell checkout>, BAKEOFF_OUT=<json path>. It writes
   * `{"checks":[{"id":"...","ok":true,"detail":"..."}]}` to BAKEOFF_OUT. Its exit code is ignored;
   * a missing/invalid BAKEOFF_OUT = ScoreResult.status "error".
   */
  acceptanceCmd: string;
  /** Live smoke, same interface as acceptanceCmd, scored as its own column. */
  smokeCmd?: string;
  /** Default 600000. */
  scoreTimeoutMs?: number;
}

export interface JudgeSpec {
  agent: string;
  model?: string;
  effort?: EffortLevel;
  /** Default 30. */
  wallMinutes?: number;
}

export interface BakeoffPlan {
  experiment: string;
  base: {
    /** Local path or URL of the repo to mirror. */
    repo: string;
    /** Full 40-char SHA every cell starts at. */
    sha: string;
    /** Shell run in each fresh cell checkout before method init (e.g. "bun install --frozen-lockfile"). */
    setup?: string;
  };
  contract: ContractSpec;
  methods: MethodSpec[];
  builders: BuilderSpec[];
  /** Repeats per method x builder, >= 1. */
  runs: number;
  /** Per-build wall-clock bound, minutes. */
  wallMinutes: number;
  /** Retries per cell after a timeout or launch error, default 1. Provider-limit stops do not use a retry. */
  retries?: number;
  /** How many cells run at once, default 1. */
  parallel?: number;
  /** "agent": one lane per distinct builder agent (claude, codex), each running its own cells in plan order;
   *  never two cells of the same agent at once. `parallel` is then ignored. */
  parallelBy?: "agent";
  /** Token cap over the whole outDir (builds + judges, across resumes). At or above it nothing more launches. */
  maxTokens?: number;
  judge: JudgeSpec;
  /** Global agent dirs snapshotted before and diffed after every cell (default DEFAULT_GLOBAL_WATCH). */
  globalWatch?: string[];
  /** How globalWatch changes are judged (see docs/BAKEOFF.md, Contamination). */
  watch?: {
    /** Globs (`~/...` relative to HOME, or absolute) whose changes are dropped before classifying.
     *  Default DEFAULT_WATCH_IGNORE. A value here replaces the default. */
    ignore?: string[];
    /** true: every change counts as contamination (no method-related / unrelated split). Default false. */
    strict?: boolean;
  };
  /**
   * How each cell is confined (#296, docs/BAKEOFF.md "Cell sandbox"). auto (default): seatbelt on
   * macOS, home elsewhere. seatbelt: cell HOME plus a Seatbelt policy that denies every write
   * outside the cell. home: cell HOME only. off: the pre-#296 behaviour (builders get the real HOME).
   */
  sandbox?: "auto" | "seatbelt" | "home" | "off";
  /** Output dir, default <plan dir>/<experiment>-out. */
  outDir?: string;
}

/** Dirs (under the real HOME, `~/` prefix) whose new entries after a cell mean an installer leaked. */
export const DEFAULT_GLOBAL_WATCH = [
  "~/.claude/skills", "~/.claude/commands", "~/.claude/agents",
  "~/.agents/skills", "~/.codex/prompts", "~/.codex/skills", "~/.codex/agents",
  "~/.gemini/commands", "~/.cursor/commands", "~/.config/opencode/commands",
  "~/.kittify", "~/.spec-kitty", "~/.qwen", "~/.kilocode",
  "~/.agent", "~/.augment", "~/.amazonq", "~/.windsurf", "~/.kiro/prompts",
];

/** Changes here are host noise (Claude Code's own skill sync), dropped before classifying. */
export const DEFAULT_WATCH_IGNORE = ["~/.claude/skills/synced/**"];

export interface CheckResult { id: string; ok: boolean; detail?: string }

export interface ScoreResult {
  status: "ran" | "error" | "timeout";
  checks: CheckResult[];
  passed: number;
  total: number;
  durationMs: number;
  /** Last 4000 chars of the command's stdout+stderr. */
  outputTail?: string;
}

export interface ModelTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

export interface TokenMeasure {
  /** Sum over main session + subagents. total = input + output + cacheRead + cacheWrite (reasoning is inside output where the host reports it so; never added twice). */
  total: number;
  /** Tokens of the host's advisor (claude `advisor_message` usage iterations), already inside total. 0 when none / not reported (codex). */
  advisor?: number;
  /** total - advisor. */
  excludingAdvisor?: number;
  /** Model ids the advisor iterations ran on (e.g. claude-fable-5-2). */
  advisorModels?: string[];
  tokens: ModelTokens;
  /** Per model id (main + subagents), same fields. */
  byModel: Record<string, ModelTokens>;
  /** Number of subagent transcripts folded in. */
  subagents: number;
  /** Effort as recorded in the transcript (claude: per assistant msg / api request; codex: turn_context), level -> count. */
  effortSeen: Record<string, number>;
  /** true when every recorded effort equals the requested one (and at least one was recorded). */
  effortOk: boolean;
  /** Transcript files read. */
  transcripts: string[];
  /** Skill / slash-command names the host listed as available at session start (claude init event; codex: from skill files seen). */
  visibleNames: string[];
  /** Where the counts came from: "host" = the builder CLI's own session store (independent of ach),
   *  "ach-raw" = ach's raw log usage events (the same numbers as recordTokens, not an independent check).
   *  Unset for claude and codex (host transcripts, the original measures). */
  source?: "host" | "ach-raw";
  /** Caveats on what the source covers (e.g. gemini's chat log omits the CLI's utility-model calls). */
  notes?: string[];
}

/** A builder that exposes no token counts at all: tokens are n/a, never 0. */
export interface TokenUnavailable {
  reason: string;
  /** Credits the builder metered instead (kiro), summed over this run's usage records. */
  credits?: number;
}

export interface AttemptRecord {
  attempt: number; // 1-based
  runId?: string;
  sessionId?: string;
  exitStatus: string; // RunResult.exitStatus, or "launch-error"
  startedAt: number;
  endedAt: number;
  wallMs: number;
  timedOut: boolean;
  providerLimit: boolean;
  error?: string;
  /** RunRecord.rawTranscript (or the host's own transcript path when ach did not copy one). */
  transcript?: string;
  tokens?: TokenMeasure;
  /** Set instead of `tokens` when the builder reports no token data at all (kiro, a metering:"none" descriptor). */
  tokensUnavailable?: TokenUnavailable;
  /** RunRecord.totals tokens, kept as a control against TokenMeasure. */
  recordTokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface SandboxViolation {
  process: string;
  /** Seatbelt operation, e.g. file-write-create, network-outbound. */
  operation: string;
  target: string;
  count: number;
}

export interface CellSandboxRecord {
  mode: "seatbelt" | "home" | "off";
  /** The tag every deny message of this cell's policy ends with. */
  tag?: string;
  /** <cell>/sandbox/profile.sb (seatbelt). */
  profile?: string;
  /** Agent CLIs the cell shimmed: name -> real binary. */
  shims?: Record<string, string>;
  /** Shim launch lines over all attempts. A builder launch that adds none fails the cell. */
  launches: number;
  /** Denials the kernel reported for this cell's tag (best effort: not every process gets reported). */
  violations: SandboxViolation[];
  /** Global agent dirs an installer filled in the cell HOME instead of the real one ("~/.claude/commands (15)"). */
  caught: string[];
  /** Login seeding notes (token expiry, missing login). Never a token. */
  notes?: string[];
}

export interface ContaminationResult {
  ok: boolean;
  /**
   * Changes under the globalWatch dirs (snapshot to depth 2) between before init and after the
   * builder, one line each, path with a ~/ prefix: "+ <path>" added, "~ <path>" modified (type,
   * size or mtime of a file / link; mtime of a dir), "- <path>" removed. Only METHOD-RELATED lines
   * (a path segment starts with a plan marker or matches a traceWord; every line with watch.strict)
   * land here, and any of them = contaminated.
   */
  globalNew: string[];
  /** Global changes outside the methods (same line format): reported, never counted. Ignored paths are in neither list. */
  unrelated?: string[];
  /**
   * Non-marker global changes the cell could NOT have made (#304): the attempt ran under the seatbelt
   * policy and the path is outside every root it may write, so another process (another session, a host
   * sync) wrote it. Same line format; recorded for the audit, never counted, no cell warning. A marker
   * or traceWord path never lands here: it stays in globalNew whoever wrote it.
   */
  outsideCell?: string[];
  /** Foreign method markers seen (in visibleNames or in the cell checkout's agent dirs). */
  foreign: string[];
}

export type CellOutcome = "done" | "timeout" | "error" | "provider-limit" | "contaminated";

export interface CellResult {
  cellId: CellId;
  method: MethodId;
  builder: BuilderId;
  run: number;
  /** <outDir>/cells/<cellId with ':' -> '_'> */
  dir: string;
  /** The cell's git checkout (dir/repo). */
  repoDir: string;
  baseSha: string;
  /** Resolved method version (versionCmd output) or MethodSpec.version. */
  methodVersion?: string;
  attempts: AttemptRecord[];
  outcome: CellOutcome;
  /** `git diff <baseSha>` of the final tree incl. untracked files, as a file in dir. */
  diffPath?: string;
  diffStats?: { files: number; added: number; removed: number };
  acceptance?: ScoreResult;
  smoke?: ScoreResult;
  contamination?: ContaminationResult;
  /** How the cell was confined, and what the confinement blocked or caught (#296). */
  sandbox?: CellSandboxRecord;
  /** Real errors only (init failed, launch error, diff failed, ...). */
  error?: string;
  /** Notes that do not make the cell fail: "work left on branch X", "scored partial work ...", a parallel global-diff caveat. */
  warnings?: string[];
}

export interface BlindFinding {
  letter: string;
  /** Filled by unblind. */
  cellId?: CellId;
  severity: "high" | "medium" | "low";
  item?: string | null;
  file: string;
  line: number;
  quote: string;
  why: string;
  /** true when `quote` occurs at (or within 3 lines of) file:line in the cell's final tree. */
  verified?: boolean;
}

export interface BakeoffResults {
  experiment: string;
  issue?: number;
  contractTitle: string;
  baseSha: string;
  startedAt: number;
  endedAt?: number;
  /** method id -> resolved version string. */
  toolVersions: Record<MethodId, string>;
  builders: BuilderSpec[];
  methods: { id: MethodId; label?: string }[];
  runs: number;
  wallMinutes: number;
  judge: JudgeSpec;
  cells: CellResult[];
  findings: BlindFinding[];
  /** letter -> cellId, written only after review. */
  blindKey?: Record<string, CellId>;
  /** Letters whose judge did not finish with success (failed, timed out, provider limit) after its retries:
   *  their findings are incomplete, not zero. Written by the review phase. */
  reviewIncomplete?: string[];
  /** Tokens spent so far (builds + judges, every invocation), set when plan.maxTokens is. */
  tokensSpent?: number;
  maxTokens?: number;
  /** true when THIS invocation refused a launch because tokensSpent >= maxTokens. */
  budgetStopped?: boolean;
}
