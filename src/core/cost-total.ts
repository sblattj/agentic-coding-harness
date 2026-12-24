// What a summed cost may claim (every total in the CLI, MCP, web and reports).
//
//   nothing priced   no total: null in JSON, n/a in text
//   some priced      the known part, marked partial, with how many are missing
//   all priced       the total, and a true zero stays 0
//   nothing to sum   0: an empty period cost nothing

export interface CostTotal {
  /** Null when nothing in the sum has a price: the total is unknown, not free. */
  costUsd: number | null;
  /** Present (true) only when some, but not all, items have a price: costUsd is then a lower bound. */
  costPartial?: true;
}

/** @param sum the priced items' cost  @param count all items  @param unpriced items without a price */
export function costTotal(sum: number, count: number, unpriced: number): CostTotal {
  if (unpriced <= 0) return { costUsd: sum };
  if (unpriced >= count) return { costUsd: null };
  return { costUsd: sum, costPartial: true };
}

/** Text after a cost: ` (partial, +2 unpriced)`, ` (+2 unpriced)` when nothing is priced, or empty. */
export function unpricedNote(count: number, unpriced: number): string {
  if (unpriced <= 0) return "";
  return unpriced >= count ? ` (+${unpriced} unpriced)` : ` (partial, +${unpriced} unpriced)`;
}

/** Add two costs that may be unknown; unknown only when both are. */
export function addKnownCost(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a === null || a === undefined) return b ?? null;
  return b === null || b === undefined ? a : a + b;
}

/** Ascending order by cost with unknown costs last: a missing price must not rank as the cheapest. */
export function compareCost(a: number | null | undefined, b: number | null | undefined): number {
  const x = a ?? null;
  const y = b ?? null;
  if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
  return x - y;
}
