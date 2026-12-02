import type { RuntimeConfig } from "@scoutops/config";
import {
  AiProviderSettingsStore,
  aiProviderSettingsFile,
  aiProviderFetch,
} from "@scoutops/credentials";
import { OpenAiIntelligenceProductClassifier } from "./intelligence-product-association.js";
import { OpenAiCompatibleAnalysisAdapter } from "./ai-analysis-worker.js";

export function configuredAiStore(config: RuntimeConfig) {
  return new AiProviderSettingsStore(
    aiProviderSettingsFile(),
    config.security.credentialsMasterKey,
    config.security.credentialsMasterKeyVersion,
    { ...config.ai, provider: "环境配置" },
  );
}
/** Snapshot once per work item; a provider switch never relabels an in-flight result. */
export function configuredIntelligenceClassifier(
  store: AiProviderSettingsStore,
  timeoutCap = 300000,
) {
  const snapshot = () => {
    const c = store.read();
    return new OpenAiIntelligenceProductClassifier(
      c.model,
      c.baseUrl,
      c.apiKey,
      Math.min(c.timeoutMs, timeoutCap),
      c.source === "administrator" ? aiProviderFetch : fetch,
    );
  };
  return {
    snapshot,
    get model() {
      return store.read().model;
    },
    associate: (...args: Parameters<OpenAiIntelligenceProductClassifier["associate"]>) =>
      snapshot().associate(...args),
    selectPrimary: (...args: Parameters<OpenAiIntelligenceProductClassifier["selectPrimary"]>) =>
      snapshot().selectPrimary(...args),
    classifySupplies: (
      ...args: Parameters<OpenAiIntelligenceProductClassifier["classifySupplies"]>
    ) => snapshot().classifySupplies(...args),
    classifyCompetitors: (
      ...args: Parameters<OpenAiIntelligenceProductClassifier["classifyCompetitors"]>
    ) => snapshot().classifyCompetitors(...args),
  };
}
export function configuredAnalysisAdapter(store: AiProviderSettingsStore, timeoutCap = 300000) {
  const snapshot = () => {
    const c = store.read();
    return new OpenAiCompatibleAnalysisAdapter(
      c.model,
      c.baseUrl,
      c.apiKey,
      Math.min(c.timeoutMs, timeoutCap),
      c.source === "administrator" ? aiProviderFetch : fetch,
    );
  };
  return {
    snapshot,
    get model() {
      return store.read().model;
    },
    analyze: (input: unknown) => snapshot().analyze(input),
  };
}
