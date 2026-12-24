import type { NavigationShellKind } from "./navigation-shell-route-state";

export interface GuardSummary {
  shell: NavigationShellKind;
  organization_id: string | null;
  workspace_id: string | null;
  organization_name: string | null;
  workspace_name: string | null;
  roles: string[];
  capabilities: string[];
  platform_roles: string[];
  platform_capabilities: string[];
  guard_reason: string;
  account_rehearsal?: true;
}
