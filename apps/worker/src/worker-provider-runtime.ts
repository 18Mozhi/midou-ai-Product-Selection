import type { RuntimeConfig } from "@scoutops/config";
import { ProviderAdapterRegistry } from "@scoutops/provider-adapters";
import {
  AUTOMATIC_PROVIDER_SOURCE_HOSTS,
  createBuiltinSourceAdapters,
  createProviderSourceFetch,
} from "@scoutops/provider-sources";

export function createWorkerProviderRuntime(config: RuntimeConfig) {
  const providerFetch = createProviderSourceFetch(
    config.providerAdapters.proxy,
    {},
    AUTOMATIC_PROVIDER_SOURCE_HOSTS,
  );
  const registry = new ProviderAdapterRegistry({
    healthTimeoutMs: config.providerAdapters.healthTimeoutMs,
    maxResponseBytes: config.providerAdapters.maxResponseBytes,
    maxItemsPerBatch: config.providerAdapters.maxItemsPerBatch,
  });
  for (const adapter of createBuiltinSourceAdapters(providerFetch)) registry.register(adapter);

  return { providerFetch, registry };
}
