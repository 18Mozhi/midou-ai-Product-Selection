import type { Component } from "vue";
import { asyncSurface } from "../ui/async-surface";

const componentModules: Record<string, () => Promise<{ default: Component }>> = {
  "./AdminAiSettingsPage.vue": () => import("./AdminAiSettingsPage.vue"),
  "./DiscoveryOverlay.vue": () => import("./DiscoveryOverlay.vue"),
  "./HomeDashboard.vue": () => import("./HomeDashboard.vue"),
  "./ApprovalWorkspace.vue": () => import("./ApprovalWorkspace.vue"),
  "./NotificationCenter.vue": () => import("./NotificationCenter.vue"),
  "./PersonalCenter.vue": () => import("./PersonalCenter.vue"),
  "./OrganizationAdminCenter.vue": () => import("./OrganizationAdminCenter.vue"),
  "./PlatformDashboard.vue": () => import("./PlatformDashboard.vue"),
  "./PlatformAccountCenter.vue": () => import("./PlatformAccountCenter.vue"),
  "./PlatformManagementCenter.vue": () => import("./PlatformManagementCenter.vue"),
  "./PlatformLogCenter.vue": () => import("./PlatformLogCenter.vue"),
  "./PlatformGovernanceCenter.vue": () => import("./PlatformGovernanceCenter.vue"),
  "./RedisResilienceCenter.vue": () => import("./RedisResilienceCenter.vue"),
  "./MySqlResilienceCenter.vue": () => import("./MySqlResilienceCenter.vue"),
  "./FileResilienceCenter.vue": () => import("./FileResilienceCenter.vue"),
  "./CrawlerSchedulerCenter.vue": () => import("./CrawlerSchedulerCenter.vue"),
  "./TrendDashboard.vue": () => import("./TrendDashboard.vue"),
  "./ScoreRuleConsole.vue": () => import("./ScoreRuleConsole.vue"),
  "./OpportunityWorkspace.vue": () => import("./OpportunityWorkspace.vue"),
  "./SourcingWorkspace.vue": () => import("./SourcingWorkspace.vue"),
  "./CostRuleConsole.vue": () => import("./CostRuleConsole.vue"),
  "./ProviderRuntimeSurface.vue": () => import("./ProviderRuntimeSurface.vue"),
  "./CollectionRuntimeSurface.vue": () => import("./CollectionRuntimeSurface.vue"),
  "./PlatformDataCenter.vue": () => import("./PlatformDataCenter.vue"),
  "./SecurityOperationsCenter.vue": () => import("./SecurityOperationsCenter.vue"),
  "./OpenPlatformCenter.vue": () => import("./OpenPlatformCenter.vue"),
};

const lazy = (name: string) => {
  const loader = componentModules[`./${name}.vue`];
  if (!loader) throw new Error(`missing lazy component: ${name}`);
  return asyncSurface(loader);
};

export const DiscoveryOverlay = lazy("DiscoveryOverlay");

export const surfaceComponents: Record<string, Component> = {
  "admin-ai-settings": lazy("AdminAiSettingsPage"),
  "home-dashboard": lazy("HomeDashboard"),
  "approval-workspace": lazy("ApprovalWorkspace"),
  "notification-center": lazy("NotificationCenter"),
  "personal-center": lazy("PersonalCenter"),
  "organization-admin-center": lazy("OrganizationAdminCenter"),
  "platform-dashboard": lazy("PlatformDashboard"),
  "platform-account-center": lazy("PlatformAccountCenter"),
  "platform-management-center": lazy("PlatformManagementCenter"),
  "platform-log-center": lazy("PlatformLogCenter"),
  "platform-governance-center": lazy("PlatformGovernanceCenter"),
  "redis-resilience-center": lazy("RedisResilienceCenter"),
  "mysql-resilience-center": lazy("MySqlResilienceCenter"),
  "file-resilience-center": lazy("FileResilienceCenter"),
  "crawler-scheduler-center": lazy("CrawlerSchedulerCenter"),
  "trend-dashboard": lazy("TrendDashboard"),
  "score-rule-console": lazy("ScoreRuleConsole"),
  "opportunity-workspace": lazy("OpportunityWorkspace"),
  "sourcing-workspace": lazy("SourcingWorkspace"),
  "cost-rule-console": lazy("CostRuleConsole"),
  "provider-runtime-surface": lazy("ProviderRuntimeSurface"),
  "collection-runtime-surface": lazy("CollectionRuntimeSurface"),
  "platform-data-center": lazy("PlatformDataCenter"),
  "security-operations-center": lazy("SecurityOperationsCenter"),
  "open-platform-center": lazy("OpenPlatformCenter"),
};
