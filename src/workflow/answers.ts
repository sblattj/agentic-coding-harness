import Ajv from "ajv";
import Ajv2019 from "ajv/dist/2019.js";
import Ajv2020 from "ajv/dist/2020.js";
import type { StepOptions } from "./config.ts";

type CheckedAnswer = { value: unknown } | { invalid: string };

const ajvOptions = { strict: false, allErrors: true };
const draft7 = new Ajv.default(ajvOptions);
const draft2019 = new Ajv2019.default(ajvOptions);
const draft2020 = new Ajv2020.default(ajvOptions);

/** The trimmed reply, then the body of each Markdown code fence in order. */
export function jsonCandidates(answer: string): string[] {
  const candidates = [answer.trim()];
  for (const match of answer.matchAll(/^[ \t]*\x60{3,}[ \t]*(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\x60{3,}[ \t]*$/gim)) {
    candidates.push(match[1]!);
  }
  return candidates;
}

export function answerParser(schema: StepOptions["schema"]): (answer: string) => CheckedAnswer {
  if (schema === undefined) return (answer) => answer.trim() === "" ? { invalid: "Missing answer" } : { value: answer.trim() };
  if (typeof schema === "object" && Object.keys(schema).length === 1 && Array.isArray(schema.vote)) {
    const options: unknown[] = schema.vote;
    if (options.length === 0 || options.some((option) => typeof option !== "string" || option === "" || option.trim() !== option)
      || new Set(options).size !== options.length) {
      throw new Error("Vote schema requires unique, nonempty string options");
    }
    return (answer) => {
      const value = answer.trim();
      return options.includes(value) ? { value: { vote: value } } : { invalid: `Expected one of ${options.join(", ")}` };
    };
  }

  const dialect = typeof schema === "object" ? schema.$schema : undefined;
  const ajv = typeof dialect === "string" && dialect.includes("draft-07") ? draft7
    : typeof dialect === "string" && dialect.includes("2019-09") ? draft2019 : draft2020;
  const validate = ajv.compile(schema);
  return (answer) => {
    // The whole reply first, then each fenced block in order: members often
    // put a sentence before or after the fence, or show an example first.
    // The first candidate that parses and validates wins; otherwise report
    // the schema error of the first one that parsed.
    let firstError: string | undefined;
    for (const candidate of jsonCandidates(answer)) {
      let value: unknown;
      try {
        value = JSON.parse(candidate) as unknown;
      } catch {
        continue;
      }
      if (validate(value)) return { value };
      firstError ??= ajv.errorsText(validate.errors);
    }
    return { invalid: firstError ?? "Answer is missing or is not JSON" };
  };
}

/** An answer that counts: the host finished, or gave its answer and then sat idle. */
export const isValid = (state: string): boolean => state === "done" || state === "finished-then-idled";

export interface Choice {
  value: unknown;
  count: number;
  members: string[];
}
export interface Tally {
  fields: Record<string, Choice[]>;
  invalid: string[];
  timedOut: string[];
}

function canonicalValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => compare(a, b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalValue(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function tallyAnswers(members: Record<string, { state: string; value?: unknown }>): Tally {
  const groups = new Map<string, Map<string, Choice>>();
  const invalid: string[] = [];
  const timedOut: string[] = [];
  for (const [id, member] of Object.entries(members)) {
    if (member.state === "invalid") invalid.push(id);
    if (member.state === "timeout") timedOut.push(id);
    if (!isValid(member.state)) continue;
    const value = member.value;
    const fields = value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.entries(value) : [["answer", value] as const];
    for (const [key, item] of fields) {
      let choices = groups.get(key);
      if (choices === undefined) groups.set(key, choices = new Map());
      const serialized = canonicalValue(item);
      let choice = choices.get(serialized);
      if (choice === undefined) choices.set(serialized, choice = { value: item, count: 0, members: [] });
      choice.count += 1;
      choice.members.push(id);
    }
  }
  return {
    fields: Object.fromEntries([...groups].map(([key, choices]) => [
      key, [...choices.entries()].sort(([a, left], [b, right]) => right.count - left.count || compare(a, b)).map(([, choice]) => choice),
    ])),
    invalid,
    timedOut,
  };
}

type JsonSchema = Record<string, unknown>;

function resolveRef(root: JsonSchema, node: unknown): JsonSchema | undefined {
  if (node === null || typeof node !== "object") return undefined;
  const ref = (node as JsonSchema).$ref;
  if (typeof ref !== "string") return node as JsonSchema;
  const match = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(ref);
  return match ? resolveRef(root, (root[match[1]!] as JsonSchema | undefined)?.[match[2]!]) : undefined;
}

const choiceSchema = (node: JsonSchema | undefined): boolean => node !== undefined &&
  (Array.isArray(node.enum) || "const" in node || ["boolean", "integer", "number"].includes(node.type as string));

/**
 * Fields whose values are choices rather than free text: a vote, an enum or
 * const, a boolean or a number in the step schema. Without a schema the whole
 * answer counts when every value is one short line.
 */
export function choiceFields(schema: StepOptions["schema"], tally: Tally): Set<string> {
  if (schema === undefined) {
    const answers = tally.fields.answer ?? [];
    const short = answers.every(({ value }) => typeof value === "string" && value.length <= 80 && !value.includes("\n"));
    return new Set(short ? ["answer"] : []);
  }
  if (typeof schema === "object" && Array.isArray((schema as JsonSchema).vote)) return new Set(["vote"]);
  const root = schema as JsonSchema;
  const fields = new Set<string>();
  if (choiceSchema(resolveRef(root, root))) fields.add("answer");
  const properties = resolveRef(root, root)?.properties;
  if (properties !== null && typeof properties === "object") {
    for (const [key, node] of Object.entries(properties)) if (choiceSchema(resolveRef(root, node))) fields.add(key);
  }
  return fields;
}

/**
 * Code-written disagreement lines for a tally: one line per choice field where
 * members chose two or more values, naming the members behind each value,
 * plus members with no valid answer. Free text is left to the judge.
 */
export function disagreementLines(tally: Tally, fields: Set<string>, label = ""): string[] {
  const lines: string[] = [];
  for (const [field, choices] of Object.entries(tally.fields)) {
    if (choices.length < 2 || !fields.has(field)) continue;
    const split = choices.map((choice) => `${JSON.stringify(choice.value)} (${choice.count}: ${choice.members.join(", ")})`);
    lines.push(`- ${label}${field}: ${split.join(" vs ")}`);
  }
  for (const id of tally.invalid) lines.push(`- ${label}${id} gave no valid answer`);
  for (const id of tally.timedOut) lines.push(`- ${label}${id} timed out`);
  return lines;
}

export function disagreementSection(lines: string[]): string {
  return ["", "", "## Disagreements from the code tally", "",
    ...(lines.length ? lines : ["- None: every valid answer agreed on every choice field."]), ""].join("\n");
}
