import type { createApiClient } from "./api-client";

export interface SelectionSetupStep {
  code: "score" | "market" | "competition" | "cost" | "risk";
  label: string;
  description: string;
  ready: boolean;
  route: string;
}

export interface AutomaticSelectionReadiness {
  available: boolean;
  readyCount: number;
  allReady: boolean;
  steps: SelectionSetupStep[];
}

interface ScoreRuleLike {
  status: string;
  dimensions?: Array<{
    code: string;
    weight: number;
    evidence_group: string;
  }>;
}

interface StatusRuleLike {
  status: string;
  platform?: string;
  market?: string;
  fee_lines?: Array<{ type: string; currency?: string | null }>;
  conversion_rates?: Array<{ base_currency: string; quote_currency: string }>;
  automatic_scope?: { product_family?: string } | null;
}

const scoreRuleRoute = "/opportunities/scoring-rules";

export const unavailableAutomaticSelectionReadiness = (): AutomaticSelectionReadiness => ({
  available: false,
  readyCount: 0,
  allReady: false,
  steps: [],
});

export async function loadAutomaticSelectionReadiness(
  request: ReturnType<typeof createApiClient>,
  signal?: AbortSignal,
): Promise<AutomaticSelectionReadiness> {
  const [scoreRules, costRules] = await Promise.allSettled([
    request<ScoreRuleLike[]>("/opportunity-score-rules", { signal }),
    request<StatusRuleLike[]>("/cost-rules", { signal }),
  ]);
  if (
    scoreRules.status !== "fulfilled" ||
    costRules.status !== "fulfilled" ||
    !Array.isArray(scoreRules.value.data) ||
    !Array.isArray(costRules.value.data)
  ) {
    return unavailableAutomaticSelectionReadiness();
  }
  return resolveAutomaticSelectionReadiness(scoreRules.value.data, costRules.value.data);
}

export function resolveAutomaticSelectionReadiness(
  scoreRules: ScoreRuleLike[],
  costRules: StatusRuleLike[],
): AutomaticSelectionReadiness {
  const activeScoreRule = scoreRules.find((rule) => rule.status === "active"),
    activeDimensions = (activeScoreRule?.dimensions ?? []).filter(
      (dimension) => Number(dimension.weight) > 0,
    ),
    hasEvidenceGroup = (group: string) =>
      activeDimensions.some((dimension) => dimension.evidence_group === group),
    hasRiskDimension = activeDimensions.some((dimension) => dimension.code === "risk"),
    automaticCostMarkets = [
      ...new Set(
        costRules
          .filter(
            (rule) =>
              rule.status === "active" &&
              rule.platform === "amazon" &&
              typeof rule.market === "string" &&
              rule.market.trim().length > 0 &&
              rule.market !== "GLOBAL" &&
              rule.automatic_scope?.product_family === "phone_case" &&
              rule.fee_lines?.some(
                (line) =>
                  line.type === "logistics" &&
                  Boolean(line.currency) &&
                  rule.conversion_rates?.some(
                    (rate) => rate.base_currency === "CNY" && rate.quote_currency === line.currency,
                  ),
              ),
          )
          .map((rule) => rule.market!),
      ),
    ].sort(),
    hasAutomaticCostPolicy = automaticCostMarkets.length > 0,
    steps: SelectionSetupStep[] = [
      {
        code: "score",
        label: "评分规则",
        description: activeScoreRule
          ? "已启用显式权重与推荐阈值。"
          : "创建、审批并启用评分权重与推荐阈值。",
        ready: Boolean(activeScoreRule),
        route: scoreRuleRoute,
      },
      {
        code: "market",
        label: "市场质量门",
        description: hasEvidenceGroup("market")
          ? "评分规则已要求真实市场证据。"
          : "在评分规则中启用市场证据维度。",
        ready: Boolean(activeScoreRule) && hasEvidenceGroup("market"),
        route: scoreRuleRoute,
      },
      {
        code: "competition",
        label: "竞争质量门",
        description: hasEvidenceGroup("competition")
          ? "竞争证据维度已启用；具体商品仍需实际竞品详情。"
          : "在评分规则中启用竞争证据维度。",
        ready: Boolean(activeScoreRule) && hasEvidenceGroup("competition"),
        route: scoreRuleRoute,
      },
      {
        code: "cost",
        label: "成本质量门",
        description:
          hasEvidenceGroup("cost") && hasAutomaticCostPolicy
            ? `仅覆盖 ${automaticCostMarkets.join("、")} 的 Amazon 手机壳；范围外仍可按真实证据评分，不代表单品利润已通过。`
            : "启用成本维度，并发布含物流与换算依据的费用规则。",
        ready: Boolean(activeScoreRule) && hasEvidenceGroup("cost") && hasAutomaticCostPolicy,
        route: "/sourcing/cost-rules",
      },
      {
        code: "risk",
        label: "风险质量门",
        description: hasRiskDimension ? "评分规则已启用风险维度。" : "在评分规则中启用风险维度。",
        ready: Boolean(activeScoreRule) && hasRiskDimension,
        route: scoreRuleRoute,
      },
    ],
    readyCount = steps.filter((step) => step.ready).length;
  return {
    available: true,
    readyCount,
    allReady: readyCount === steps.length,
    steps,
  };
}
