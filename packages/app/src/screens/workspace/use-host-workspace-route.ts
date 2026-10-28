import { useLayoutEffect, useMemo } from "react";
import { useIsFocused, useNavigation, type NavigationProp } from "expo-router/react-navigation";
import { useLocalSearchParams } from "expo-router";
import { useHostRouteServerId } from "@/navigation/host-route-context";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import {
  decodeWorkspaceIdFromPathSegment,
  parseWorkspaceOpenIntent,
  type WorkspaceOpenIntent,
} from "@/utils/host-routes";
import { prepareWorkspaceTab } from "@/utils/prepare-workspace-tab";
import { parseWorkspaceRef, type WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

function getParamValue(value: string | string[] | undefined): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value)) {
    const firstValue = value[0];
    return typeof firstValue === "string" ? firstValue.trim() : "";
  }
  return "";
}

function getOpenIntentTarget(openIntent: WorkspaceOpenIntent): WorkspaceTabTarget {
  if (openIntent.kind === "agent") {
    return { kind: "agent", agentId: openIntent.agentId };
  }
  if (openIntent.kind === "terminal") {
    return { kind: "terminal", terminalId: openIntent.terminalId };
  }
  if (openIntent.kind === "file") {
    return { kind: "file", path: openIntent.path };
  }
  if (openIntent.kind === "setup") {
    return { kind: "setup", workspaceId: openIntent.workspaceId };
  }
  return { kind: "draft", draftId: openIntent.draftId };
}

/**
 * Owns matched-route workspace identity and `?open=` consumption for the host workspace leaf.
 *
 * Reads matched params locally (`useHostRouteServerId()` + `useLocalSearchParams()`) and gates on
 * synchronous `useIsFocused()`, so `?open=` always binds to the matched destination workspace in
 * Commit 1 with zero `null` flash on return from Settings or New workspace.
 */
export function useHostWorkspaceRoute(): WorkspaceRef | null {
  const navigation = useNavigation<
    NavigationProp<{
      "workspace/[workspaceId]/index": { serverId: string; workspaceId: string; open?: string };
    }>
  >();
  const routeServerId = useHostRouteServerId();
  const isRouteFocused = useIsFocused();
  const params = useLocalSearchParams<{
    workspaceId?: string | string[];
    open?: string | string[];
  }>();

  const routeWorkspace = useMemo(() => {
    const rawWorkspaceId = getParamValue(params.workspaceId);
    const workspaceId = rawWorkspaceId ? decodeWorkspaceIdFromPathSegment(rawWorkspaceId) : null;
    if (!routeServerId || !workspaceId) return null;
    return parseWorkspaceRef({ serverId: routeServerId, workspaceId });
  }, [routeServerId, params.workspaceId]);

  const activeWorkspace = isRouteFocused ? routeWorkspace : null;
  const openValue = getParamValue(params.open);

  // Consumes ?open= strictly against the matched routeWorkspace in the same render as params.open,
  // eliminating any cross-workspace race when switching WS1 -> WS2?open=...
  useLayoutEffect(() => {
    if (!openValue || !routeWorkspace || !isRouteFocused) return;
    const openIntent = parseWorkspaceOpenIntent(openValue);
    if (openIntent) {
      prepareWorkspaceTab(
        {
          serverId: routeWorkspace.serverId,
          workspaceId: routeWorkspace.workspaceId,
          target: getOpenIntentTarget(openIntent),
          pin: openIntent.kind === "agent",
        },
        { openTab: useWorkspaceLayoutStore.getState().deferOpenTab },
      );
    }
    navigation.setParams({ open: undefined });
  }, [navigation, openValue, routeWorkspace, isRouteFocused]);

  return activeWorkspace;
}
