import { randomUUID } from "node:crypto";
import type { AgentBackgroundWorkSummary } from "@getpaseo/protocol/messages";

export interface AgentBackgroundWorkInput {
  id: string;
  /** Provider-neutral kind; consumers treat unknown kinds as other work. */
  kind: string;
  description: string | null;
  command?: string;
  canStop?: boolean;
}

export interface AgentBackgroundWorkItem extends AgentBackgroundWorkInput {
  startedAt: string;
  stopToken?: string;
}

export interface DaemonBackgroundWorkKey {
  agentId: string;
  namespace: "heartbeat" | "change-request-watch";
  id: string;
}

export interface DaemonBackgroundWorkInput extends DaemonBackgroundWorkKey {
  kind: string;
  description: string | null;
  startedAt: string;
  countsAsRunning?: boolean;
  stop: () => Promise<void>;
}

export interface PluginBackgroundWorkInput {
  /** Unique among one plugin's items for one agent. */
  id: string;
  description: string;
  /** ISO 8601. Defaults to the time of the first report of this id. */
  startedAt?: string;
}

export interface PluginBackgroundWorkReport {
  agentId: string;
  pluginId: string;
  items: readonly PluginBackgroundWorkInput[];
}

interface DaemonBackgroundWork {
  item: AgentBackgroundWorkItem;
  countsAsRunning: boolean;
  /** Absent for work a plugin reports: only the plugin can end it. */
  stop?: DaemonBackgroundWorkInput["stop"];
}

const HEARTBEAT_ID_PREFIX = "heartbeat:";
const DAEMON_ID_PREFIX = "daemon:";
const PLUGIN_ID_PREFIX = `${DAEMON_ID_PREFIX}plugin:`;
const PROVIDER_ID_ESCAPE = "provider:";

export const PLUGIN_BACKGROUND_WORK_KIND = "plugin";
export const PLUGIN_BACKGROUND_WORK_MAX_ITEMS = 20;
export const PLUGIN_BACKGROUND_WORK_MAX_ID_LENGTH = 128;
export const PLUGIN_BACKGROUND_WORK_MAX_DESCRIPTION_LENGTH = 200;

// The app shows a description as written, so it must not span lines or reorder its row.
const CONTROL_OR_LINE_BREAK = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

/** A report travels in every background work update, so it stays small. */
export function assertPluginBackgroundWorkItems(items: readonly PluginBackgroundWorkInput[]): void {
  if (items.length > PLUGIN_BACKGROUND_WORK_MAX_ITEMS) {
    throw new Error(
      `A plugin can report at most ${PLUGIN_BACKGROUND_WORK_MAX_ITEMS} background work items for an agent`,
    );
  }
  const seen = new Set<string>();
  for (const { id, description, startedAt } of items) {
    if (id.length === 0 || id.length > PLUGIN_BACKGROUND_WORK_MAX_ID_LENGTH) {
      throw new Error(
        `Background work item id must have 1 to ${PLUGIN_BACKGROUND_WORK_MAX_ID_LENGTH} characters`,
      );
    }
    if (seen.has(id)) {
      throw new Error(`Background work item id is reported twice: ${JSON.stringify(id)}`);
    }
    seen.add(id);
    if (
      description.trim().length === 0 ||
      description.length > PLUGIN_BACKGROUND_WORK_MAX_DESCRIPTION_LENGTH
    ) {
      throw new Error(
        `Background work item description must have 1 to ${PLUGIN_BACKGROUND_WORK_MAX_DESCRIPTION_LENGTH} characters`,
      );
    }
    if (CONTROL_OR_LINE_BREAK.test(description)) {
      throw new Error("Background work item description must be one line of text");
    }
    if (startedAt !== undefined && Number.isNaN(Date.parse(startedAt))) {
      throw new Error(`Background work item startedAt is not a date: ${JSON.stringify(startedAt)}`);
    }
  }
}

export function isDaemonBackgroundWorkItem(item: { id: string }): boolean {
  return item.id.startsWith(HEARTBEAT_ID_PREFIX) || item.id.startsWith(DAEMON_ID_PREFIX);
}

function daemonItemId({ namespace, id }: DaemonBackgroundWorkKey): string {
  return namespace === "heartbeat"
    ? HEARTBEAT_ID_PREFIX + id
    : `${DAEMON_ID_PREFIX}${namespace}:${id}`;
}

function encodeProviderItemId(id: string): string {
  // Preserve existing wire IDs outside the reserved namespaces.
  return isDaemonBackgroundWorkItem({ id }) || id.startsWith(PROVIDER_ID_ESCAPE)
    ? PROVIDER_ID_ESCAPE + id
    : id;
}

/**
 * Live inventory per agent. Providers replace their entire contribution with `apply`.
 * Daemon services publish individual items that outlive provider sessions. A plugin replaces
 * its entire report for an agent; the report lasts until the plugin stops or the agent goes away.
 */
export class AgentBackgroundWorkStore {
  private readonly providerItems = new Map<string, AgentBackgroundWorkItem[]>();
  private readonly daemonItems = new Map<string, Map<string, DaemonBackgroundWork>>();

  apply(
    agentId: string,
    inputs: readonly AgentBackgroundWorkInput[],
    timestamp: string = new Date().toISOString(),
  ): AgentBackgroundWorkItem[] | null {
    const previous = this.providerItems.get(agentId);
    const previousById = new Map(previous?.map((item) => [item.id, item]));
    const seen = new Set<string>();
    const next: AgentBackgroundWorkItem[] = [];
    for (const input of inputs) {
      const id = encodeProviderItemId(input.id);
      if (seen.has(id)) continue;
      seen.add(id);
      next.push({
        id,
        kind: input.kind,
        description: input.description,
        ...(input.command ? { command: input.command } : {}),
        ...(input.canStop
          ? { canStop: true, stopToken: previousById.get(id)?.stopToken ?? randomUUID() }
          : {}),
        startedAt: previousById.get(id)?.startedAt ?? timestamp,
      });
    }
    if (previous && sameItems(previous, next)) return null;
    this.providerItems.set(agentId, next);
    return this.list(agentId);
  }

  setDaemonBackgroundWork(input: DaemonBackgroundWorkInput): AgentBackgroundWorkItem[] | null {
    const { agentId, kind, description, startedAt, countsAsRunning = true, stop } = input;
    const id = daemonItemId(input);
    const items = this.daemonItems.get(agentId) ?? new Map<string, DaemonBackgroundWork>();
    const previous = items.get(id);
    const item: AgentBackgroundWorkItem = {
      id,
      kind,
      description,
      startedAt,
      canStop: true,
      stopToken: previous?.item.stopToken ?? randomUUID(),
    };
    items.set(id, { item, countsAsRunning, stop });
    this.daemonItems.set(agentId, items);
    return previous?.countsAsRunning === countsAsRunning && sameItems([previous.item], [item])
      ? null
      : this.list(agentId);
  }

  removeDaemonBackgroundWork(key: DaemonBackgroundWorkKey): AgentBackgroundWorkItem[] | null {
    const { agentId } = key;
    const items = this.daemonItems.get(agentId);
    if (!items?.delete(daemonItemId(key))) return null;
    if (items.size === 0) this.daemonItems.delete(agentId);
    return this.list(agentId);
  }

  /** Replaces what one plugin reports for an agent. An empty list withdraws the report. */
  reportPluginBackgroundWork(
    { agentId, pluginId, items: inputs }: PluginBackgroundWorkReport,
    timestamp: string = new Date().toISOString(),
  ): AgentBackgroundWorkItem[] | null {
    const prefix = `${PLUGIN_ID_PREFIX}${pluginId}:`;
    const previous = this.daemonItems.get(agentId);
    const seen = new Set<string>();
    const next: AgentBackgroundWorkItem[] = [];
    for (const input of inputs) {
      const id = prefix + input.id;
      if (seen.has(id)) continue;
      seen.add(id);
      next.push({
        id,
        kind: PLUGIN_BACKGROUND_WORK_KIND,
        description: input.description,
        // The plugin's string is read once here, in the daemon's time zone, so every client
        // computes the same elapsed time.
        startedAt:
          input.startedAt === undefined
            ? (previous?.get(id)?.item.startedAt ?? timestamp)
            : new Date(input.startedAt).toISOString(),
      });
    }
    return this.replaceDaemonItems(agentId, prefix, next);
  }

  /** Withdraws everything a plugin reported, and returns the new list of each agent it changed. */
  clearPluginBackgroundWork(
    pluginId: string,
  ): Array<{ agentId: string; items: AgentBackgroundWorkItem[] }> {
    const changed: Array<{ agentId: string; items: AgentBackgroundWorkItem[] }> = [];
    for (const agentId of this.daemonItems.keys()) {
      const items = this.replaceDaemonItems(agentId, `${PLUGIN_ID_PREFIX}${pluginId}:`, []);
      if (items) changed.push({ agentId, items });
    }
    return changed;
  }

  /** Withdraws every plugin's report for an agent that is archived or deleted. */
  clearAgentPluginBackgroundWork(agentId: string): AgentBackgroundWorkItem[] | null {
    return this.replaceDaemonItems(agentId, PLUGIN_ID_PREFIX, []);
  }

  /** Swaps the plugin-reported items under `prefix`. They carry no `stop`, and each counts as running. */
  private replaceDaemonItems(
    agentId: string,
    prefix: string,
    next: readonly AgentBackgroundWorkItem[],
  ): AgentBackgroundWorkItem[] | null {
    const items = this.daemonItems.get(agentId) ?? new Map<string, DaemonBackgroundWork>();
    const previous = [...items.values()]
      .map(({ item }) => item)
      .filter(({ id }) => id.startsWith(prefix));
    if (sameItems(previous, next)) return null;
    for (const { id } of previous) items.delete(id);
    for (const item of next) items.set(item.id, { item, countsAsRunning: true });
    if (items.size === 0) this.daemonItems.delete(agentId);
    else this.daemonItems.set(agentId, items);
    return this.list(agentId);
  }

  async stopDaemon(agentId: string, itemId: string, stopToken: string): Promise<void> {
    const work = this.daemonItems.get(agentId)?.get(itemId);
    if (!work?.stop || work.item.stopToken !== stopToken) {
      throw new Error("Background work is no longer available to stop");
    }
    await work.stop();
  }

  authorizeProviderStop(agentId: string, itemId: string, stopToken: string): string {
    const item = this.providerItems.get(agentId)?.find(({ id }) => id === itemId);
    if (!item?.canStop || item.stopToken !== stopToken) {
      throw new Error("Background work is no longer available to stop");
    }
    return itemId.startsWith(PROVIDER_ID_ESCAPE) ? itemId.slice(PROVIDER_ID_ESCAPE.length) : itemId;
  }

  list(agentId: string): AgentBackgroundWorkItem[] {
    const items = [...(this.providerItems.get(agentId) ?? [])];
    for (const { item } of this.daemonItems.get(agentId)?.values() ?? []) {
      items.push(item);
    }
    return items;
  }

  summary(agentId: string): AgentBackgroundWorkSummary | undefined {
    const items = this.providerItems.get(agentId);
    const daemonItems = this.daemonItems.get(agentId);
    if (!items && !daemonItems) return undefined;

    const count = (items?.length ?? 0) + (daemonItems?.size ?? 0);
    let runningCount = items?.length ?? 0;
    for (const work of daemonItems?.values() ?? []) {
      if (work.countsAsRunning) runningCount++;
    }
    return runningCount === count ? { count } : { count, runningCount };
  }

  clear(agentId: string): AgentBackgroundWorkItem[] | null {
    if (!this.providerItems.delete(agentId)) return null;
    return this.list(agentId);
  }
}

function sameItems(
  left: readonly AgentBackgroundWorkItem[],
  right: readonly AgentBackgroundWorkItem[],
): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => {
      const other = right[index];
      return (
        item.id === other.id &&
        item.kind === other.kind &&
        item.description === other.description &&
        item.command === other.command &&
        item.canStop === other.canStop &&
        item.stopToken === other.stopToken &&
        item.startedAt === other.startedAt
      );
    })
  );
}
