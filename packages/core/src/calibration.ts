import type { EffortLevel, ModelTier, RoutingFile, RoutingPair, RoutingSuggestion, TokenUsage } from "@acp/shared";

/** How the first run of one task went. */
export interface RunFact {
  taskId: string;
  adapter: string;
  score: number;
  tier: ModelTier;
  effort: EffortLevel;
  /** 0 when the tool reported no tokens. */
  units: number;
  passedFirstTime: boolean;
}

const MIN_SAMPLES = 8;
const LADDER: RoutingPair[] = [
  { tier: "fast", effort: "low" }, { tier: "fast", effort: "medium" },
  { tier: "balanced", effort: "medium" }, { tier: "balanced", effort: "high" },
  { tier: "frontier", effort: "high" }, { tier: "frontier", effort: "xhigh" }
];
const TIERS: ModelTier[] = ["fast", "balanced", "frontier"];
const EFFORTS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/** Also orders pairs that are not on the ladder. */
const strength = (p: RoutingPair) => TIERS.indexOf(p.tier) * 10 + EFFORTS.indexOf(p.effort);
const same = (a: RoutingPair, b: RoutingPair) => a.tier === b.tier && a.effort === b.effort;
const passRate = (facts: RunFact[]) => facts.filter((f) => f.passedFirstTime).length / facts.length;
/** Units spent for each first-time pass. */
const unitsPerPass = (facts: RunFact[]) => {
  const rate = passRate(facts);
  return rate ? facts.reduce((sum, f) => sum + f.units, 0) / facts.length / rate : Infinity;
};
const name = (p: RoutingPair) => `${p.tier}/${p.effort}`;

export function quotaUnits(u: TokenUsage): number {
  return (u.inputTokens + 0.1 * u.cachedInputTokens + 5 * u.outputTokens) / 1000;
}

/** At most one change for each row of the matrix, from the tasks that ran in its score band. */
export function suggestRouting(facts: RunFact[], matrix: RoutingFile["matrix"]): RoutingSuggestion[] {
  const rows = [...matrix].sort((a, b) => a.maxScore - b.maxScore);
  return rows.flatMap((row, i): RoutingSuggestion[] => {
    const lower = rows[i - 1];
    const upper = rows[i + 1];
    const from: RoutingPair = { tier: row.tier, effort: row.effort };
    const band = facts.filter((f) => f.score > (lower?.maxScore ?? -1) && f.score <= row.maxScore);
    const current = band.filter((f) => same(f, from));
    const rung = LADDER.findIndex((p) => same(p, from));
    const fits = (to: RoutingPair) => (!lower || strength(to) >= strength(lower)) && (!upper || strength(to) <= strength(upper));
    const tasks = `Tasks scoring ${(lower?.maxScore ?? -1) + 1}-${row.maxScore}`;
    const suggest = (to: RoutingPair, basis: RunFact[], reason: string): RoutingSuggestion[] => {
      const cost = unitsPerPass(basis.filter((f) => f.units > 0));
      return fits(to)
        ? [{ maxScore: row.maxScore, from, to, samples: basis.length, firstPassRate: passRate(basis), unitsPerPass: Number.isFinite(cost) ? cost : null, reason }]
        : [];
    };
    const passed = `${current.filter((f) => f.passedFirstTime).length} of ${current.length} passed the first time on ${name(from)}`;
    const enough = current.length >= MIN_SAMPLES;

    if (enough && passRate(current) < 0.6) {
      const up = rung >= 0 ? LADDER[rung + 1] : undefined;
      return up ? suggest(up, current, `${tasks} often fail: ${passed}. Use ${name(up)}.`) : [];
    }

    // Cheaper pairs somebody picked by hand. Cost is compared within one tool, on runs that reported tokens.
    const better = LADDER.filter((p) => strength(p) < strength(from) && fits(p)).flatMap((to) => {
      const tried = band.filter((f) => same(f, to));
      if (tried.length < MIN_SAMPLES || passRate(tried) < 0.6) return [];
      const ratios = [...new Set(tried.map((f) => f.adapter))].flatMap((adapter) => {
        const mine = (list: RunFact[]) => list.filter((f) => f.adapter === adapter && f.units > 0);
        const [a, b] = [mine(tried), mine(current)];
        return a.length >= MIN_SAMPLES && b.length >= MIN_SAMPLES ? [unitsPerPass(a) / unitsPerPass(b)] : [];
      });
      // Cheaper with every tool that can be compared.
      return ratios.length && ratios.every((r) => r < 1) ? [{ to, tried, ratio: Math.max(...ratios) }] : [];
    }).sort((a, b) => a.ratio - b.ratio)[0];
    if (better) return suggest(better.to, better.tried, `${tasks} cost less on ${name(better.to)} for each task that passes than on ${name(from)}.`);

    const down = rung > 0 ? LADDER[rung - 1] : undefined;
    return enough && down && passRate(current) >= 0.9 ? suggest(down, current, `${tasks} almost always pass: ${passed}. Try ${name(down)}.`) : [];
  });
}
