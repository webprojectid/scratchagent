/**
 * Model-independent reasoning budget & output-headroom controller.
 *
 * Thinking/reasoning models (DeepSeek-R1/Reasoner, GLM-Flash thinking, Qwen3,
 * Gemini thinking, o-series) count internal reasoning tokens against `max_tokens`.
 * Without bounded reasoning effort and sufficient output headroom, a model can
 * burn 100% of `max_tokens` thinking, return empty JSON with finish_reason="length",
 * and trigger 2-3 slow repair cycles before collapsing into a generic fallback.
 */

export type ReasoningStage =
  | "discovery"
  | "outline"
  | "subfeatures"
  | "architecture"
  | "database"
  | "requirements"
  | "tasks"
  | "diagram"
  | "review"
  | "idea";

const unsupportedReasoningModels = new Set<string>();

function capabilityKey(baseUrl: string, model: string): string {
  return `${baseUrl.trim().replace(/\/$/, "").toLowerCase()}|${model.trim().toLowerCase()}`;
}

/** OpenAI-compatible reasoning effort for structured JSON generation stages. */
export function reasoningEffortForStage(_stage: ReasoningStage): "low" {
  void _stage;
  return "low";
}

export function supportsReasoningEffort(baseUrl: string, model: string): boolean {
  return !unsupportedReasoningModels.has(capabilityKey(baseUrl, model));
}

export function markReasoningEffortUnsupported(baseUrl: string, model: string): void {
  unsupportedReasoningModels.add(capabilityKey(baseUrl, model));
}

export function clearReasoningCapabilityCache(): void {
  unsupportedReasoningModels.clear();
}

/**
 * Build model-independent reasoning throttling parameters.
 * Always keeps `reasoning_effort: "low"` + `enable_thinking: false` so thinking models
 * (such as DeepSeek V4.1 Flash / GLM Flash) bound internal deliberation instead of
 * running away past 120s+ stage timeouts; Pro achieves deeper specificity through
 * 16k output token headroom (`stageMaxTokens`) and domain-specific Principal prompts.
 */
export function reasoningParamsForStage(
  stage: ReasoningStage,
  deepReasoning = false,
): {
  reasoning_effort: "low";
  enable_thinking: false;
} {
  void stage;
  void deepReasoning;
  return {
    reasoning_effort: "low",
    enable_thinking: false,
  };
}

/**
 * Detect HTTP 400/422 errors caused by a provider rejecting `reasoning_effort`
 * or `enable_thinking` as an unknown or unsupported request field.
 */
export function isUnsupportedReasoningParamError(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  if (/reasoning_effort|enable_thinking|reasoning|thinking/i.test(body)) {
    return /unknown|unrecognized|unsupported|not\s+supported|invalid|extra|forbidden|unexpected|additional\s+propert/i.test(body);
  }
  return /extra_forbidden|unrecognized\s+request\s+argument|additional\s+properties\s+are\s+not\s+allowed/i.test(body);
}

/**
 * Output token budget per stage with headroom for both reasoning tokens and full JSON.
 * Truncation retries (`truncatedRetry = true`) receive extra headroom up to 16384.
 */
export function stageMaxTokens(stage: ReasoningStage, truncatedRetry = false, deepReasoning = false): number {
  if (deepReasoning && stage !== "diagram") {
    if (stage === "database") return truncatedRetry ? 28672 : 24576;
    return truncatedRetry ? 20480 : 16384;
  }
  const base =
    stage === "tasks"
      ? 16384
      : stage === "subfeatures" ||
          stage === "discovery" ||
          stage === "database" ||
          stage === "requirements" ||
          stage === "review"
        ? 12288
        : stage === "diagram"
          ? 4096
          : 8192;
  if (!truncatedRetry) return base;
  if (stage === "diagram") return 8192;
  return Math.min(16384, Math.max(base, base + 4096));
}

/**
 * Detect when a provider hit its output token limit because hidden reasoning
 * consumed most or all of the budget before JSON completed.
 */
export function isReasoningStarved(input: {
  finishReason?: string;
  content?: string;
  reasoningTokens?: number | null;
  tokensOut?: number | null;
  reasoningLength?: number;
}): boolean {
  if (input.finishReason !== "length") return false;
  const contentEmpty = !(input.content ?? "").trim();
  if (contentEmpty && ((input.reasoningTokens ?? 0) > 0 || (input.reasoningLength ?? 0) > 0)) {
    return true;
  }
  const reasoning = input.reasoningTokens ?? 0;
  const out = input.tokensOut ?? 0;
  return reasoning > 0 && out > 0 && reasoning >= Math.floor(out * 0.5);
}
