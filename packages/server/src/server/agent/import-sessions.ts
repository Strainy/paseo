import type { z } from "zod";
import type { Logger } from "pino";
import pLimit from "p-limit";
import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import type {
  AgentManager,
  ManagedAgent,
  ManagedImportableProviderSession,
  ManagedImportableSessionsResult,
} from "./agent-manager.js";
import {
  providerSessionHandles,
  type AgentStorage,
  type StoredAgentRecord,
} from "./agent-storage.js";
import type { AgentProvider } from "./agent-sdk-types.js";
import { ensureAgentLoaded, type AgentLoaderManager } from "./agent-loading.js";
import { unarchiveAgentState } from "./agent-prompt.js";
import { toRecentProviderSessionDescriptorPayload } from "./agent-projections.js";
import type { WorkspaceProvisioningService } from "../session/workspace-provisioning/workspace-provisioning-service.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import type {
  FetchRecentProviderSessionsRequestMessage,
  ImportAgentRequestMessageSchema,
  RecentProviderSessionDescriptorPayload,
} from "@getpaseo/protocol/messages";
import { getParentAgentIdFromLabels, PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { createRealpathAwarePathMatcher } from "../../utils/path.js";
import type {
  ImportSessionCwdScope,
  ImportSessionCwdScopeResolver,
} from "../import-session-cwd-scope.js";

type ImportAgentRequestMessage = z.infer<typeof ImportAgentRequestMessageSchema>;

const METADATA_GENERATION_PROMPT_PREFIX =
  "Generate metadata for a coding agent based on the user prompt.";
const IMPORT_SESSION_SEARCH_SCAN_LIMIT = 500;

type SessionStores = Partial<Pick<AgentManager, "getSessionStoreProviders">>;

// A stable representative lets all aliases use the same handle key without
// multiplying the listing window by the number of configured profiles.
function sessionStoreId(manager: SessionStores, provider: AgentProvider): AgentProvider {
  return manager.getSessionStoreProviders?.(provider)?.[0] ?? provider;
}

const IMPORT_SESSION_CWD_FANOUT_CONCURRENCY = 4;
const importSessionCwdFanoutLimits = new WeakMap<object, ReturnType<typeof pLimit>>();

export type ImportSessionAgentManager = AgentLoaderManager &
  SessionStores &
  Pick<
    AgentManager,
    | "archiveSnapshot"
    | "closeAgent"
    | "getTimeline"
    | "hasStoredHistory"
    | "importProviderSession"
    | "notifyAgentState"
    | "reconcileProviderHistory"
    | "unarchiveSnapshot"
  >;

const providerSessionImportMutations = new WeakMap<
  ImportSessionAgentManager,
  Map<string, Promise<unknown>>
>();

export interface NormalizedImportAgentRequest {
  provider: AgentProvider;
  providerHandleId: string;
  cwd?: string;
  workspaceId?: string;
  newWorkspace?: boolean;
  sourceCwd?: string;
  labels?: Record<string, string>;
  requestId: string;
}

export class ImportSessionsRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ImportSessionsRequestError";
  }
}

export interface ListImportableProviderSessionsInput {
  request: FetchRecentProviderSessionsRequestMessage;
  agentManager: SessionStores & Pick<AgentManager, "listAgents" | "listImportableSessions">;
  agentStorage: Pick<AgentStorage, "readImportHoldings">;
  providerSnapshotManager: Pick<ProviderSnapshotManager, "getProviderLabel">;
  /** Optional session-scope predicate applied before sorting and pagination. */
  allowsCwd?: (cwd: string) => boolean;
  importSessionCwdScopeResolver?: ImportSessionCwdScopeResolver;
}

export interface ListImportableProviderSessionsResult {
  entries: RecentProviderSessionDescriptorPayload[];
  filteredAlreadyImportedCount: number;
  providerErrors: Array<{ provider: string; message: string }>;
}

export interface ImportProviderSessionInput {
  request: NormalizedImportAgentRequest;
  workspaceProvisioning: Pick<WorkspaceProvisioningService, "runInImportWorkspace">;
  agentManager: ImportSessionAgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
}

export interface ImportProviderSessionResult {
  snapshot: ManagedAgent;
  timelineSize: number;
  createdWorkspace: PersistedWorkspaceRecord | null;
}

interface ImportedProviderSession {
  snapshot: ManagedAgent;
  timelineSize: number;
}

// COMPAT(import-agent-request-v1): accept legacy {provider, sessionId} shape
// alongside the new {providerId, providerHandleId} shape. Old clients
// (< target daemon floor) send the legacy fields. Drop the fallbacks and the
// .optional() in messages.ts when the supported client floor is >= the daemon
// version that ships the new shape (target: 2026-11-08).
export function normalizeImportAgentRequest(
  msg: ImportAgentRequestMessage,
): NormalizedImportAgentRequest | { error: string } {
  const provider = msg.providerId ?? msg.provider;
  const providerHandleId = msg.providerHandleId ?? msg.sessionId;
  if (!provider || !providerHandleId) {
    return { error: "Import requires providerId and providerHandleId" };
  }
  if (msg.workspaceId && msg.newWorkspace) {
    return { error: "Import targets either workspaceId or a new workspace, not both" };
  }
  if (msg.workspaceId !== undefined && msg.sourceCwd !== undefined) {
    return { error: "Import cannot target both a workspace and a source directory" };
  }
  return {
    provider: provider as AgentProvider,
    providerHandleId,
    cwd: msg.cwd,
    workspaceId: msg.workspaceId,
    newWorkspace: msg.newWorkspace,
    sourceCwd: msg.sourceCwd,
    labels: msg.labels,
    requestId: msg.requestId,
  };
}

export async function listImportableProviderSessions(
  input: ListImportableProviderSessionsInput,
): Promise<ListImportableProviderSessionsResult> {
  const { request, agentManager, agentStorage, providerSnapshotManager } = input;
  const requestCwd = request.cwd;
  if (request.includeLinkedWorktrees && requestCwd === undefined) {
    throw new ImportSessionsRequestError(
      "invalid_scope",
      "Linked-worktree provider session import requires a cwd",
    );
  }
  const cwdScope =
    request.includeLinkedWorktrees && requestCwd !== undefined
      ? await requireImportSessionCwdScopeResolver(input).resolve(requestCwd, {
          reason: "list-provider-sessions",
        })
      : null;
  const limit = request.limit ?? 20;
  const sinceTimestamp = parseRecentProviderSessionsSince(request.since);
  const providerFilter = request.providers ? new Set(request.providers) : undefined;
  const importedSessions = await collectImportedProviderSessions(
    agentManager,
    agentStorage,
    providerFilter,
  );
  const importedHandles = importedSessions.handles;
  const query = normalizeImportSessionQuery(request.query);
  const listingLimit = query ? IMPORT_SESSION_SEARCH_SCAN_LIMIT : limit + importedSessions.count;

  let sessions: ManagedImportableProviderSession[];
  let fetchedProviderErrors: Array<{ provider: string; message: string }> = [];
  if (cwdScope) {
    const listing = await listImportableSessionsForCwdScope({
      cwdScope,
      agentManager,
      limit: limit + importedSessions.count,
      providerFilter,
    });
    sessions = listing.sessions;
    fetchedProviderErrors = listing.providerErrors;
  } else {
    const listing = await agentManager.listImportableSessions({
      limit: listingLimit,
      ...(query ? { query } : {}),
      ...(query ? { scanLimit: IMPORT_SESSION_SEARCH_SCAN_LIMIT } : {}),
      providerFilter,
      cwd: requestCwd,
    });
    sessions = listing.sessions;
    fetchedProviderErrors = listing.providerErrors;
  }
  let filteredAlreadyImportedCount = 0;
  const candidates: ManagedImportableProviderSession[] = [];
  const matchesLocation = createImportSessionLocationMatcher({
    cwdScope,
    requestCwd,
    allowsCwd: input.allowsCwd,
  });
  for (const session of sessions) {
    if (!(await matchesLocation(session.cwd))) {
      continue;
    }
    if (sinceTimestamp !== null && session.lastActivityAt.getTime() < sinceTimestamp) {
      continue;
    }
    if (isMetadataGenerationSession(session)) {
      continue;
    }
    if (
      importedHandles.has(
        toProviderSessionHandleKey(
          sessionStoreId(agentManager, session.provider),
          session.providerHandleId,
        ),
      )
    ) {
      filteredAlreadyImportedCount += 1;
      continue;
    }
    candidates.push(session);
  }

  const entries = candidates
    .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime())
    .slice(0, limit)
    .map((descriptor) =>
      toRecentProviderSessionDescriptorPayload(descriptor, {
        providerLabel: providerSnapshotManager.getProviderLabel(descriptor.provider),
      }),
    );

  return {
    entries,
    filteredAlreadyImportedCount,
    providerErrors: fetchedProviderErrors,
  };
}

/** Applies the session-scope predicate first, then the requested cwd or linked-worktree scope. */
function createImportSessionLocationMatcher(input: {
  cwdScope: ImportSessionCwdScope | null;
  requestCwd: string | undefined;
  allowsCwd: ((cwd: string) => boolean) | undefined;
}): (cwd: string) => boolean | Promise<boolean> {
  const { cwdScope, requestCwd, allowsCwd } = input;
  let matchesRequestCwd: ((candidate: string) => boolean | Promise<boolean>) | null = null;
  if (cwdScope) {
    matchesRequestCwd = (candidate) => cwdScope.matchesCwd(candidate);
  } else if (requestCwd) {
    matchesRequestCwd = createRealpathAwarePathMatcher(requestCwd);
  }
  return (cwd) => {
    if (allowsCwd && !allowsCwd(cwd)) {
      return false;
    }
    return matchesRequestCwd ? matchesRequestCwd(cwd) : true;
  };
}

function normalizeImportSessionQuery(query: string | undefined): string | null {
  const normalized = query?.trim().toLowerCase();
  return normalized ? normalized : null;
}

export async function importProviderSession(
  input: ImportProviderSessionInput,
): Promise<ImportProviderSessionResult> {
  const cwd = input.request.cwd;
  if (!cwd) {
    throw new Error("Import requires cwd from the selected provider session");
  }
  const key = await resolveProviderSessionImportMutationKey(input);
  return serializeProviderSessionImport(input.agentManager, key, async () => {
    const placement = await input.workspaceProvisioning.runInImportWorkspace(
      {
        cwd,
        requestedWorkspaceId: input.request.workspaceId,
        newWorkspace: input.request.newWorkspace,
        requestedSourceCwd: input.request.sourceCwd,
      },
      (workspace) => importProviderSessionNow(input, cwd, workspace.workspaceId),
      {
        resolveTitle: (imported) =>
          resolveImportedWorkspaceTitle(input.agentStorage, imported.snapshot),
      },
    );
    return { ...placement.value, createdWorkspace: placement.createdWorkspace };
  });
}

async function resolveImportedWorkspaceTitle(
  agentStorage: Pick<AgentStorage, "get">,
  snapshot: ManagedAgent,
): Promise<string | null> {
  const stored = await agentStorage.get(snapshot.id);
  const raw = stored?.title ?? snapshot.config.title ?? null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function importProviderSessionNow(
  input: ImportProviderSessionInput,
  cwd: string,
  workspaceId: string,
): Promise<ImportedProviderSession> {
  const { provider, providerHandleId, labels } = input.request;

  const currentRecords = await input.agentStorage.listByProviderSession(provider, providerHandleId);
  const allMatchingRecords = await input.agentStorage.listByProviderSession(
    input.agentManager.getSessionStoreProviders?.(provider) ?? provider,
    providerHandleId,
    { includePreviousSessions: true },
  );
  const activeRecord = allMatchingRecords.find((record) => !record.archivedAt);
  if (activeRecord) {
    throw new Error(`Provider session is already imported: ${providerHandleId}`);
  }
  const archivedRecord = currentRecords.find((record) => record.archivedAt);
  if (archivedRecord?.persistence && archivedRecord.archivedAt) {
    if (!createRealpathAwarePathMatcher(cwd)(archivedRecord.cwd)) {
      throw new Error(`Provider session cwd does not match import cwd: ${providerHandleId}`);
    }
    const requestedParentAgentId = getParentAgentIdFromLabels(input.request.labels);
    const labelPatch: Record<string, string | null> = { ...input.request.labels };
    if (
      Object.hasOwn(archivedRecord.labels, PARENT_AGENT_ID_LABEL) ||
      Object.hasOwn(input.request.labels ?? {}, PARENT_AGENT_ID_LABEL)
    ) {
      labelPatch[PARENT_AGENT_ID_LABEL] = requestedParentAgentId;
    }
    // Capture whether Paseo already owns a timeline before loading; when true,
    // ensureAgentLoaded keeps that history without reading the provider, so
    // reconcileProviderHistory appends any turns added externally on disk.
    const historyPresent = await input.agentManager.hasStoredHistory(archivedRecord.id);
    await unarchiveAgentState(input.agentStorage, input.agentManager, archivedRecord.id, {
      workspaceId,
      labels: Object.keys(labelPatch).length > 0 ? labelPatch : undefined,
    });
    try {
      const snapshot = await ensureAgentLoaded(archivedRecord.id, {
        agentManager: input.agentManager,
        agentStorage: input.agentStorage,
        logger: input.logger,
      });
      if (historyPresent) {
        await input.agentManager.reconcileProviderHistory(archivedRecord.id);
      }
      return {
        snapshot: input.agentManager.getAgent(archivedRecord.id) ?? snapshot,
        timelineSize: (await input.agentManager.getTimeline(snapshot.id)).length,
      };
    } catch (error) {
      await rollbackArchivedImport(input, archivedRecord, archivedRecord.archivedAt);
      throw error;
    }
  }

  const snapshot = await input.agentManager.importProviderSession({
    provider,
    providerHandleId,
    cwd,
    workspaceId,
    labels,
  });
  await unarchiveAgentState(input.agentStorage, input.agentManager, snapshot.id);

  return {
    snapshot,
    timelineSize: (await input.agentManager.getTimeline(snapshot.id)).length,
  };
}

async function serializeProviderSessionImport<T>(
  agentManager: ImportSessionAgentManager,
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  let mutations = providerSessionImportMutations.get(agentManager);
  if (!mutations) {
    mutations = new Map();
    providerSessionImportMutations.set(agentManager, mutations);
  }

  const previous = mutations.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  mutations.set(key, next);
  try {
    return await next;
  } finally {
    if (mutations.get(key) === next) {
      mutations.delete(key);
    }
  }
}

async function resolveProviderSessionImportMutationKey(
  input: ImportProviderSessionInput,
): Promise<string> {
  const { provider, providerHandleId } = input.request;
  const providers = input.agentManager.getSessionStoreProviders?.(provider) ?? [provider];
  const matchingRecord = (
    await input.agentStorage.listByProviderSession(providers, providerHandleId, {
      includePreviousSessions: true,
    })
  ).at(0);
  return matchingRecord
    ? `agent\0${matchingRecord.id}`
    : `handle\0${toProviderSessionHandleKey(providers[0] ?? provider, providerHandleId)}`;
}

async function rollbackArchivedImport(
  input: ImportProviderSessionInput,
  archivedRecord: StoredAgentRecord,
  archivedAt: string,
): Promise<void> {
  try {
    if (input.agentManager.getAgent(archivedRecord.id)) {
      await input.agentManager.closeAgent(archivedRecord.id);
    }
    await input.agentManager.archiveSnapshot(archivedRecord.id, archivedAt);
  } catch (error) {
    input.logger.error(
      { err: error, agentId: archivedRecord.id },
      "Failed to re-archive provider session after import failure",
    );
  }

  try {
    await input.agentStorage.upsert(archivedRecord);
  } catch (error) {
    input.logger.error(
      { err: error, agentId: archivedRecord.id },
      "Failed to restore archived agent record after import failure",
    );
  }
}

function requireImportSessionCwdScopeResolver(
  input: ListImportableProviderSessionsInput,
): ImportSessionCwdScopeResolver {
  if (!input.importSessionCwdScopeResolver) {
    throw new ImportSessionsRequestError(
      "linked_worktree_scope_unavailable",
      "Linked-worktree provider session import is unavailable",
    );
  }
  return input.importSessionCwdScopeResolver;
}

async function listImportableSessionsForCwdScope(input: {
  cwdScope: ImportSessionCwdScope;
  agentManager: Pick<AgentManager, "listImportableSessions">;
  limit: number;
  providerFilter: Set<string> | undefined;
}): Promise<ManagedImportableSessionsResult> {
  const limit = getImportSessionCwdFanoutLimit(input.agentManager);
  const lists = await Promise.all(
    input.cwdScope.exactCwds.map((cwd) =>
      limit(() =>
        input.agentManager.listImportableSessions({
          limit: input.limit,
          providerFilter: input.providerFilter,
          cwd,
        }),
      ),
    ),
  );

  // The same provider fails once per fanned-out cwd; report it once.
  const providerErrorsByProvider = new Map<
    string,
    ManagedImportableSessionsResult["providerErrors"][number]
  >();
  for (const result of lists) {
    for (const providerError of result.providerErrors) {
      if (!providerErrorsByProvider.has(providerError.provider)) {
        providerErrorsByProvider.set(providerError.provider, providerError);
      }
    }
  }

  const sessionsByHandle = new Map<string, ManagedImportableProviderSession>();
  for (const session of lists.flatMap((result) => result.sessions)) {
    // A provider can treat cwd as a hint. Filter before deduplication so an
    // out-of-scope descriptor cannot displace the valid scoped descriptor.
    if (!(await input.cwdScope.matchesCwd(session.cwd))) continue;
    const key = toProviderSessionHandleKey(session.provider, session.providerHandleId);
    const previous = sessionsByHandle.get(key);
    if (!previous || previous.lastActivityAt.getTime() < session.lastActivityAt.getTime()) {
      sessionsByHandle.set(key, session);
    }
  }
  return {
    sessions: Array.from(sessionsByHandle.values()).sort(
      (left, right) => right.lastActivityAt.getTime() - left.lastActivityAt.getTime(),
    ),
    providerErrors: Array.from(providerErrorsByProvider.values()),
  };
}

function getImportSessionCwdFanoutLimit(agentManager: object): ReturnType<typeof pLimit> {
  const existing = importSessionCwdFanoutLimits.get(agentManager);
  if (existing) return existing;
  const created = pLimit({ concurrency: IMPORT_SESSION_CWD_FANOUT_CONCURRENCY });
  importSessionCwdFanoutLimits.set(agentManager, created);
  return created;
}

function parseRecentProviderSessionsSince(since: string | undefined): number | null {
  if (!since) {
    return null;
  }
  const timestamp = Date.parse(since);
  if (Number.isNaN(timestamp)) {
    throw new ImportSessionsRequestError("invalid_since", "Invalid recent provider sessions since");
  }
  return timestamp;
}

async function collectImportedProviderSessions(
  agentManager: SessionStores & Pick<AgentManager, "listAgents">,
  agentStorage: Pick<AgentStorage, "readImportHoldings">,
  providerFilter: Set<string> | undefined,
): Promise<{ handles: Set<string>; count: number }> {
  const stores =
    providerFilter &&
    new Set(Array.from(providerFilter, (provider) => sessionStoreId(agentManager, provider)));
  const handles = new Set<string>();
  const sessions = new Set<string>();
  // Keep active sessions deduplicated while allowing archived foreground agents
  // to be restored through the import picker. Archived background/internal agents
  // remain excluded so hidden plugin or internal sessions never leak into import results.
  const liveAgents = agentManager.listAgents();
  const stored = await agentStorage.readImportHoldings(liveAgents.map((agent) => agent.id));

  const collect = (provider: string, handle: string, isSessionId: boolean) => {
    const store = sessionStoreId(agentManager, provider);
    if (stores && !stores.has(store)) return;
    const key = toProviderSessionHandleKey(store, handle);
    handles.add(key);
    if (isSessionId) sessions.add(key);
  };

  for (const { provider, persistence, id, background, internal } of liveAgents) {
    if (stored.restorableAgentIds.has(id) && !background && !internal) continue;
    if (!persistence) continue;
    for (const { handle, isSessionId } of providerSessionHandles(persistence)) {
      collect(provider, handle, isSessionId);
    }
  }

  for (const { provider, handle, isSessionId } of stored.sessions) {
    collect(provider, handle, isSessionId);
  }

  return { handles, count: sessions.size };
}

function toProviderSessionHandleKey(provider: string, providerHandleId: string): string {
  return `${provider}\0${providerHandleId}`;
}

export function isMetadataGenerationSession(input: { firstPromptPreview: string | null }): boolean {
  return (
    input.firstPromptPreview?.trimStart().startsWith(METADATA_GENERATION_PROMPT_PREFIX) ?? false
  );
}
