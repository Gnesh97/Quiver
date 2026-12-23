import type { RoutingDecision, RoutingFile, RoutingOverride, RoutingSignals, TaskProfileId } from "@acp/shared";

const deepKeywords = /\b(?:migrations?|refactor(?:ing|ed|s)?|architecture|concurrency|schemas?)\b/i;
const crossFileKeywords = /\b(?:multi[- ](?:file|module)|multiple files|cross[- ]file|across|integration|contracts?)\b/i;
const fileReference = /\b[\w-]+\.[a-z][a-z0-9]*\b/i;
const symbolReference = /`[^`\r\n]+`|\b[a-z][a-z0-9]*[A-Z][\w$]*\b|\b[A-Z][a-z0-9]+[A-Z][\w$]*\b|\b[A-Za-z_$][\w$]*_[\w$]+\b|\b[A-Za-z_$][\w$]*\(/;
const vagueKeywords = /\b(?:improve|optimi[sz]e|clean up|something|anything|everything|whatever|stuff|things|somehow|make (?:it|this) better|(?:fix|update|change|refactor) (?:it|this|(?:all )?the (?:code|project|app(?:lication)?|bugs?|issues?)))\b/i;

export function computeRoutingSignals(input: {
  prompt: string;
  hasOracle: boolean;
  matchedFileCount: number;
  estimatedTokens: number;
  profile: TaskProfileId;
}): RoutingSignals {
  const prompt = input.prompt.trim();
  const oracleStrength = input.hasOracle ? 0 : 2;
  const impactRadius = input.matchedFileCount <= 2 ? 0 : input.matchedFileCount <= 6 ? 1 : 2;
  const deepDependency = input.profile === "deep_debug" ? input.profile : prompt.match(deepKeywords)?.[0];
  const crossFile = input.profile === "spec_feature" ? input.profile : prompt.match(crossFileKeywords)?.[0];
  const dependencyDepth = deepDependency ? 2 : crossFile ? 1 : 0;

  const hasReference = fileReference.test(prompt) || symbolReference.test(prompt);
  let ambiguity = 1;
  if (hasReference && prompt.length >= 20) {
    ambiguity = 0;
  } else if (!hasReference && (prompt.length < 25 || vagueKeywords.test(prompt))) {
    ambiguity = 2;
  }

  const contextSize = input.estimatedTokens <= 2500 ? 0 : input.estimatedTokens <= 6000 ? 1 : 2;
  return {
    oracleStrength,
    impactRadius,
    dependencyDepth,
    ambiguity,
    contextSize,
    reasons: [
      `Oracle: ${input.hasOracle ? "available" : "unavailable"} (+${oracleStrength})`,
      `Impact radius: ${input.matchedFileCount} matched files (+${impactRadius})`,
      `Dependency depth: ${deepDependency ?? crossFile ?? "single-layer"} (+${dependencyDepth})`,
      `Ambiguity: ${ambiguity === 0 ? "explicit file or symbol" : ambiguity === 2 ? "short or vague prompt" : "partially specified"} (+${ambiguity})`,
      `Context size: ${input.estimatedTokens} estimated tokens (+${contextSize})`
    ]
  };
}

export function routeTask2D(input: {
  config: RoutingFile;
  adapterId: string;
  signals: RoutingSignals;
  override?: RoutingOverride;
}): RoutingDecision {
  const { config, adapterId, signals, override } = input;
  const score = signals.oracleStrength + signals.impactRadius + signals.dependencyDepth + signals.ambiguity + signals.contextSize;
  const matchedRule = config.matrix.find((entry) => score <= entry.maxScore);
  const rule = matchedRule ?? config.matrix[config.matrix.length - 1]!;
  const tier = override?.tier ?? rule.tier;
  const effort = override?.effort ?? rule.effort;
  const model = override?.model ?? config.tierModels[adapterId]?.[tier] ?? null;
  const overridden = Boolean(override && (override.tier || override.effort || override.model));
  const rationale = [
    ...signals.reasons,
    `Score ${score}/10: ${matchedRule ? "matrix match" : "matrix fallback"} selected ${rule.tier} tier, ${rule.effort} effort (max score ${rule.maxScore})`,
    ...(overridden ? [`Manual override: ${tier} tier, ${effort} effort, model ${model ?? "adapter default"}`] : []),
    `Model for ${adapterId}: ${model ?? "adapter default"}`
  ];
  return { tier, effort, model, score, signals, rationale, overridden };
}

export function classifyEscalation(errorText: string): "context_error" | "logic_error" {
  const normalized = errorText.replace(/[_-]+/g, " ");
  const contextError = /\b(?:context\s+(?:length|window)|token\s+limit|missing\s+(?:(?:required|expected|source|config|configuration|project|input)\s+){0,2}files?|ENOENT|no\s+such\s+file|file\s+not\s+found|cannot\s+find\s+module|module\s+not\s+found|unknown\s+import|undefined\s+path|path\s+is\s+undefined)\b/i;
  return contextError.test(normalized) ? "context_error" : "logic_error";
}
