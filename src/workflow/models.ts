// Which models can be asked, and what a name on the command line means.
// A name either finds exactly one model or the run stops: nothing is guessed
// and no other model is ever used instead.
import { spawn } from "node:child_process";
import { EFFORT_LEVELS } from "../core/effort.ts";
import { HarnessError } from "../core/types.ts";
import { signalGroup } from "./hosts.ts";
import { formatMember, memberId, parseMemberSpec, splitList, WORKFLOW_HOSTS, type Member, type MemberSpec } from "./settings.ts";

type Host = Member["host"];
export interface KnownModel {
  host: Host;
  id: string;
  /** Effort levels the host lists for this model. */
  efforts?: string[];
  /** Listed by the host as hidden: an exact id works, a spoken name does not find it. */
  hidden?: boolean;
  /** A newer version of the same model is known: a name without a version means the newer one. */
  older?: boolean;
}
export interface HostModels {
  host: Host;
  /** live: the host's own list. known: ids ach knows or your config names. none: the host has no list. */
  source: "live" | "known" | "none";
  /** Why a host that has a list gave none. */
  unavailable?: string;
  models: KnownModel[];
}

const KNOWN_CLAUDE = ["claude-opus-5-6", "claude-fable-5-2", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5"];
const OLDER_CLAUDE = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);
const LIST_TIMEOUT_MS = 20_000;

/** A host CLI's stdout. Its whole process group is stopped at the time limit, so no child of it stays behind. */
export function hostOutput(command: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "ignore"], detached: process.platform !== "win32" });
    let stdout = "", late = false;
    const interrupted = (signal: NodeJS.Signals) => {
      done();
      // Its own group does not get the terminal's Ctrl-C, and a listener here turns off the default exit.
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    const timer = setTimeout(() => { late = true; signalGroup(child, "SIGKILL"); }, timeoutMs);
    const done = () => {
      clearTimeout(timer);
      process.off("SIGINT", interrupted).off("SIGTERM", interrupted);
      signalGroup(child, "SIGKILL");
    };
    process.once("SIGINT", interrupted).once("SIGTERM", interrupted);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.once("error", (error) => { done(); reject(error); });
    child.once("close", (code, signal) => {
      done();
      if (late) reject(new Error(`no answer in ${timeoutMs / 1000} s`));
      else if (code !== 0) reject(new Error(`it exited with ${code ?? signal}`));
      else resolve(stdout);
    });
  });
}

export function parseCodexModels(stdout: string): KnownModel[] {
  const start = stdout.indexOf("{");
  const { models } = JSON.parse(stdout.slice(Math.max(0, start))) as {
    models: { slug: string; visibility?: string; supported_reasoning_levels?: (string | { effort?: string })[] }[];
  };
  return models.map(({ slug, visibility, supported_reasoning_levels: levels }) => {
    const efforts = levels?.map((level) => typeof level === "string" ? level : level.effort).filter((level) => level !== undefined);
    return { host: "codex", id: slug, ...(efforts?.length ? { efforts } : {}), ...(visibility === "hide" ? { hidden: true } : {}) };
  });
}

/** agy lists one id per effort (`gemini-4-neon-high`); those are one model with several efforts. */
export function parseAgyModels(stdout: string): KnownModel[] {
  const byId = new Map<string, KnownModel>();
  for (const line of stdout.split("\n")) {
    const id = /^([A-Za-z0-9][A-Za-z0-9._-]*)\t/.exec(line)?.[1];
    if (id === undefined) continue;
    const { model, effort } = splitTier(id);
    const entry = byId.get(model) ?? { host: "agy", id: model };
    byId.set(model, entry);
    if (effort !== undefined) (entry.efforts ??= []).push(effort);
  }
  return [...byId.values()];
}

/** `gemini-4-neon-high` is model `gemini-4-neon` at effort `high`. */
export function splitTier(id: string): { model: string; effort?: string } {
  const tier = new RegExp(`^(.+)-(${EFFORT_LEVELS.join("|")})$`).exec(id);
  return tier ? { model: tier[1]!, effort: tier[2]! } : { model: id };
}

async function liveList(host: "codex" | "agy", fallback: HostModels): Promise<HostModels> {
  const [args, parse] = host === "codex" ? [["debug", "models"], parseCodexModels] as const : [["models"], parseAgyModels] as const;
  try {
    const models = parse(await hostOutput(host, args, LIST_TIMEOUT_MS));
    if (models.length === 0) throw new Error("its list is empty");
    return { host, source: "live", models };
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "the CLI is not installed"
      : error instanceof Error ? error.message.split("\n")[0]! : String(error);
    return { ...fallback, unavailable: `\`${host} ${args.join(" ")}\` gave no list: ${reason}` };
  }
}

/** `configured`: members from saved sets and panels. Mock mode asks no host. */
export async function listModels(configured: readonly Member[], options: { mock?: boolean; hosts?: readonly Host[] } = {}): Promise<HostModels[]> {
  const from = (host: Host, ids: readonly string[] = []): HostModels => {
    const all = [...new Set([...ids, ...configured.filter((member) => member.host === host).map((member) => member.model)])];
    return { host, source: all.length ? "known" : "none", models: all.map((id) => ({ host, id, ...(host === "claude" && OLDER_CLAUDE.has(id) ? { older: true } : {}) })) };
  };
  return Promise.all((options.hosts ?? WORKFLOW_HOSTS).map(async (host) => {
    if (host === "claude") return from(host, KNOWN_CLAUDE);
    return (host === "codex" || host === "agy") && !options.mock ? liveList(host, from(host)) : from(host);
  }));
}

const VENDORS = new Set(["gpt", "claude", "gemini", "codex"]);
const words = (name: string): string[] => name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const isNumber = (word: string): boolean => /^\d+$/.test(word);
const sameWords = (a: string[], b: string[]): boolean => a.length === b.length && [...a].sort().join(" ") === [...b].sort().join(" ");

/**
 * The models a name can mean. One entry: found. The steps go from strict to
 * loose, and the first step that finds anything decides.
 */
export function matchModels(name: string, models: readonly KnownModel[], host?: Host): KnownModel[] {
  const pool = models.filter((model) => host === undefined || model.host === host);
  const own = (model: KnownModel) => host !== undefined || !(model.host === "agy" && /^(?:claude|gpt)-/.test(model.id));
  const exact = pool.filter((model) => model.id.toLowerCase() === name.toLowerCase());
  if (exact.length > 0) return exact.length > 1 ? exact.filter(own) : exact;

  const asked = words(name);
  if (asked.length === 0) return [];
  const versioned = asked.some(isNumber);
  const visible = pool.filter((model) => !model.hidden && own(model) && (versioned || !model.older));
  const bare = (model: KnownModel) => words(model.id).filter((word) => !VENDORS.has(word));
  const full = visible.filter((model) => sameWords(words(model.id), asked) || sameWords(bare(model), asked));
  if (full.length > 0) return full;

  // A version in the name must be the model's whole version: "opus 5" is not opus 5.5.
  const numbers = asked.filter(isNumber);
  const contained = visible.filter((model) => {
    const left = words(model.id);
    if (numbers.length > 0 && !sameWords(left.filter(isNumber), numbers)) return false;
    return asked.every((word) => {
      const at = left.indexOf(word);
      if (at !== -1) left.splice(at, 1);
      return at !== -1;
    });
  });
  // "neon" is gemini-4-neon, not the orchestrator variant that also has the word.
  const plain = contained.filter((model) => bare(model).every((word) => isNumber(word) || asked.includes(word)));
  return plain.length > 0 ? plain : contained;
}

const usage = (message: string): HarnessError => new HarnessError(message, "USAGE", 2);

function candidates(spec: MemberSpec, lists: readonly HostModels[], found: readonly KnownModel[]): string {
  const asked = words(spec.name).filter((word) => !isNumber(word) && !VENDORS.has(word));
  const pool = lists.filter(({ host }) => spec.host === undefined || host === spec.host).flatMap(({ models }) => models).filter((model) => !model.hidden);
  const near = pool.filter((model) => asked.some((word) => words(model.id).includes(word)));
  const shown = found.length > 0 ? found : near.length > 0 ? near : pool;
  const missing = lists.filter(({ host, unavailable }) => unavailable && (spec.host === undefined || host === spec.host)).map(({ unavailable }) => unavailable);
  return [
    shown.length ? `Candidates: ${shown.map(memberIdOf).join(", ")}.` : "No model is listed for it.",
    ...missing.map((text) => `Note: ${text}.`),
  ].join(" ");
}
const memberIdOf = (model: KnownModel): string => memberId({ host: model.host, model: model.id });

export function resolveSpec(spec: MemberSpec, lists: readonly HostModels[], label: string): Member {
  const extras = { ...(spec.effort ? { effort: spec.effort } : {}), ...(spec.wallMinutes ? { wallMinutes: spec.wallMinutes } : {}) };
  const listed = lists.find(({ host }) => host === spec.host);
  const models = lists.flatMap((list) => list.models);
  let found = matchModels(spec.name, models, spec.host);
  if (found.length === 0 && (spec.host === undefined || spec.host === "agy")) {
    // agy's own per-effort ids, such as gemini-4-neon-high.
    const tier = splitTier(spec.name);
    const match = tier.effort === undefined ? undefined
      : models.find((model) => model.host === "agy" && model.id.toLowerCase() === tier.model.toLowerCase() && model.efforts?.includes(tier.effort!));
    if (match && spec.effort !== undefined && spec.effort !== tier.effort) {
      throw usage(`${label}: '${spec.name}' is already effort ${tier.effort}, so @${spec.effort} contradicts it`);
    }
    if (match) {
      found = [match];
      extras.effort = tier.effort as Member["effort"];
    }
  }
  if (found.length === 1) {
    const { host, id, efforts } = found[0]!;
    if (spec.effort !== undefined && efforts !== undefined && !efforts.includes(spec.effort)) {
      throw usage(`${label}: ${host}:${id} has no effort '${spec.effort}' (its levels: ${efforts.join(", ")})`);
    }
    return { host, model: id, ...extras };
  }
  // A host without a list of its own cannot refute an id; the first check will.
  if (found.length === 0 && spec.host !== undefined && listed?.source !== "live" && /^[A-Za-z0-9][A-Za-z0-9._:/]*-[A-Za-z0-9._:/-]*$/.test(spec.name)) {
    return { host: spec.host, model: spec.name, ...extras };
  }
  const name = spec.host === undefined ? spec.name : `${spec.host}:${spec.name}`;
  throw usage(`${label}: '${name}' ${found.length ? `matches ${found.length} models` : "matches no model"}. ${candidates(spec, lists, found)}`);
}

/** Every problem in the list is reported at once, before any model is asked. */
export async function resolveModelNames(items: string | readonly string[], label: string, configured: readonly Member[], mock: boolean): Promise<{ member: Member; asked: string }[]> {
  const texts = typeof items === "string" ? splitList(items, label) : items;
  const specs = texts.map((text) => ({ text, spec: parseMemberSpec(text, label) }));
  const hosts = specs.some(({ spec }) => spec.host === undefined)
    ? WORKFLOW_HOSTS
    : WORKFLOW_HOSTS.filter((host) => specs.some(({ spec }) => spec.host === host));
  const lists = await listModels(configured, { mock, hosts });
  const problems: string[] = [];
  const resolved: { member: Member; asked: string }[] = [];
  for (const { text, spec } of specs) {
    try {
      const member = resolveSpec(spec, lists, label);
      if (resolved.some((earlier) => memberId(earlier.member) === memberId(member))) problems.push(`${label}: ${memberId(member)} is listed twice`);
      resolved.push({ member, asked: text });
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (problems.length > 0) throw usage(problems.join("\n"));
  return resolved;
}

/** "6.2 sol -> codex:gpt-6.2-sol", only for names that were looked up. */
export function resolutionLines(resolved: readonly { member: Member; asked: string }[]): string[] {
  return resolved.filter(({ member, asked }) => formatMember(member) !== asked.trim()).map(({ member, asked }) => `${asked.trim()} -> ${formatMember(member)}`);
}
