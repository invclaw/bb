import {
  createEnvironment,
  createImportedThreadWithEvents,
  ensurePersonalProject,
  findImportedThreadsByProviderThreadIds,
  findOrCreateProjectByLocalPathSource,
  findProjectEnvironmentByHostPath,
  getPublicProjectByLocalPathSource,
  listPublicHosts,
  type ImportedTurnRecord,
} from "@bb/db";
import {
  canonicalizeHostPath,
  isAbsoluteHostPath,
  type ThreadEventItem,
} from "@bb/domain";
import {
  nativeSessionImportListHostOutputSchema,
  nativeSessionImportReadHostOutputSchema,
  nativeSessionImportSourcesHostOutputSchema,
  type NativeSessionItem,
  type NativeSessionTranscript,
  type SessionImportCommitFailure,
  type SessionImportCommitRequest,
  type SessionImportCommitResponse,
  type SessionImportCommitSuccess,
  type SessionImportProviderSummary,
  type SessionImportProvidersRequest,
  type SessionImportProvidersResponse,
  type SessionImportSessionsRequest,
  type SessionImportSessionsResponse,
} from "@bb/server-contract";
import { experimental_sessionImportHostContract } from "@get-bb/plugin-sdk/host";
import { ApiError } from "../errors.js";
import type { AppDeps } from "../types.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "./environments/environment-provider-ids.js";
import { resolvePrimaryHostId } from "./hosts/primary-host.js";
import { requireNonDestroyedHostWithStatus } from "./lib/entity-lookup.js";
import { callPluginHostRpc } from "./plugins/plugin-host-rpc.js";
import type { ProviderRegistration } from "./providers/provider-registry.js";
import { resolveSystemProviderModels } from "./system/execution-options.js";

const SOURCES_TIMEOUT_MS = 10_000;
const LIST_TIMEOUT_MS = 20_000;
const READ_TIMEOUT_MS = 30_000;

interface OnlineTargetHost {
  id: string;
  name: string;
}

function resolveOptionalOnlineHost(
  deps: AppDeps,
  requestedHostId?: string,
): OnlineTargetHost | null {
  if (requestedHostId !== undefined) {
    const host = requireNonDestroyedHostWithStatus(deps, requestedHostId);
    if (!deps.hub.hasDaemonForHost(host.id)) {
      throw new ApiError(
        409,
        "host_offline",
        `Machine "${host.name}" is offline. Bring it online to scan or import conversations.`,
      );
    }
    return { id: host.id, name: host.name };
  }

  const hosts = listPublicHosts(deps.db);
  const primaryId = resolvePrimaryHostId(deps);
  if (primaryId !== null) {
    const primary = hosts.find(
      (host) => host.id === primaryId && deps.hub.hasDaemonForHost(host.id),
    );
    if (primary !== undefined) return { id: primary.id, name: primary.name };
  }
  const firstOnline = hosts.find((host) => deps.hub.hasDaemonForHost(host.id));
  return firstOnline === undefined
    ? null
    : { id: firstOnline.id, name: firstOnline.name };
}

function requireOnlineHost(deps: AppDeps, hostId: string): OnlineTargetHost {
  const host = requireNonDestroyedHostWithStatus(deps, hostId);
  if (!deps.hub.hasDaemonForHost(host.id)) {
    throw new ApiError(
      409,
      "host_offline",
      `Machine "${host.name}" is offline. Bring it online to scan or import conversations.`,
    );
  }
  return { id: host.id, name: host.name };
}

function providerOptionsForHost(
  registration: ProviderRegistration,
  hostId: string,
): Record<string, unknown> | undefined {
  const derived = registration.deriveHostOptions?.(hostId);
  const merged = {
    ...registration.bridgeOptions,
    ...(derived ?? {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function requireImportableProvider(deps: AppDeps, providerId: string) {
  const registration = deps.providerRegistry.get(providerId);
  if (registration === null) {
    throw new ApiError(
      404,
      "provider_not_found",
      `Provider "${providerId}" is not available.`,
    );
  }
  if (registration.info.capabilities.supportsSessionImport !== true) {
    throw new ApiError(
      409,
      "provider_session_import_unsupported",
      `Provider "${registration.info.displayName}" does not support conversation import.`,
    );
  }
  const artifact = deps.pluginHostArtifacts.get(registration.pluginId);
  if (artifact === undefined) {
    throw new ApiError(
      409,
      "provider_host_unavailable",
      `Provider "${registration.info.displayName}" does not have an active host worker.`,
    );
  }
  return { registration, artifact };
}

function toProviderSummary(
  registration: ProviderRegistration,
  result: {
    supported: boolean;
    sources: SessionImportProviderSummary["sources"];
  },
): SessionImportProviderSummary {
  const rawTint = registration.info.strings?.iconTint;
  const iconTint =
    rawTint !== undefined &&
    typeof rawTint === "object" &&
    "light" in rawTint &&
    "dark" in rawTint &&
    typeof rawTint.light === "string" &&
    typeof rawTint.dark === "string"
      ? { light: rawTint.light, dark: rawTint.dark }
      : null;

  return {
    providerId: registration.info.id,
    displayName: registration.info.displayName,
    icon: registration.info.icon?.glyph ?? null,
    logoUrl: registration.info.logoUrl ?? null,
    iconTint,
    pluginId: registration.pluginId,
    supported: result.supported,
    sources: result.sources,
  };
}

export async function listSessionImportProviders(
  deps: AppDeps,
  input: SessionImportProvidersRequest,
  signal?: AbortSignal,
): Promise<SessionImportProvidersResponse> {
  await deps.providerRegistry.whenRegistrationsSettled();
  const host = resolveOptionalOnlineHost(deps, input.hostId);
  if (host === null) {
    return {
      hostId: null,
      hostName: null,
      providers: [],
    };
  }

  const disabled = deps.providerRegistry.disabledProviderIds();
  const candidates = deps.providerRegistry
    .list()
    .filter(
      (registration) =>
        !disabled.has(registration.info.id) &&
        registration.info.capabilities.supportsSessionImport === true,
    );

  const results = await Promise.all(
    candidates.map(async (registration) => {
      const artifact = deps.pluginHostArtifacts.get(registration.pluginId);
      if (artifact === undefined) return null;
      const providerOptions = providerOptionsForHost(registration, host.id);
      try {
        const raw = await callPluginHostRpc(deps, {
          pluginId: registration.pluginId,
          contract: experimental_sessionImportHostContract,
          method: "nativeSessionImport.sources",
          input: {
            providerId: registration.info.id,
            ...(providerOptions !== undefined ? { providerOptions } : {}),
          },
          hostId: host.id,
          signal,
          timeoutMs: SOURCES_TIMEOUT_MS,
          artifact,
        });
        const parsed = nativeSessionImportSourcesHostOutputSchema.parse(raw);
        if (!parsed.supported) return null;
        return toProviderSummary(registration, parsed);
      } catch (error) {
        deps.logger.debug(
          {
            providerId: registration.info.id,
            pluginId: registration.pluginId,
            hostId: host.id,
            error: error instanceof Error ? error.message : String(error),
          },
          "Provider does not expose native session import sources",
        );
        return null;
      }
    }),
  );

  return {
    hostId: host.id,
    hostName: host.name,
    providers: results.filter(
      (entry): entry is SessionImportProviderSummary => entry !== null,
    ),
  };
}

export async function listSessionImportSessions(
  deps: AppDeps,
  input: SessionImportSessionsRequest,
  signal?: AbortSignal,
): Promise<SessionImportSessionsResponse> {
  await deps.providerRegistry.whenRegistrationsSettled();
  const host = requireOnlineHost(deps, input.hostId);
  const { registration, artifact } = requireImportableProvider(
    deps,
    input.providerId,
  );
  const providerOptions = providerOptionsForHost(registration, host.id);

  let raw: unknown;
  try {
    raw = await callPluginHostRpc(deps, {
      pluginId: registration.pluginId,
      contract: experimental_sessionImportHostContract,
      method: "nativeSessionImport.list",
      input: {
        providerId: registration.info.id,
        ...(providerOptions !== undefined ? { providerOptions } : {}),
        ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      },
      hostId: host.id,
      signal,
      timeoutMs: LIST_TIMEOUT_MS,
      artifact,
    });
  } catch (error) {
    throw new ApiError(
      502,
      "session_import_list_failed",
      error instanceof Error
        ? error.message
        : "Could not list native agent conversations.",
    );
  }

  const parsed = nativeSessionImportListHostOutputSchema.parse(raw);
  const importedBySessionId = findImportedThreadsByProviderThreadIds(deps.db, {
    hostId: host.id,
    providerId: registration.info.id,
    providerThreadIds: parsed.sessions.map((session) => session.sessionId),
  });

  return {
    available: parsed.available,
    nextCursor: parsed.nextCursor,
    sessions: parsed.sessions.map((session) => {
      const existing = importedBySessionId.get(session.sessionId);
      return {
        ...session,
        imported: existing !== undefined,
        importedThreadId: existing?.threadId ?? null,
      };
    }),
  };
}

function projectNameFromCwd(cwd: string): string {
  const segments = cwd.split(/[\\/]+/u).filter((part) => part.length > 0);
  const leaf = segments.at(-1)?.trim();
  if (leaf && leaf.length > 0) {
    return leaf.slice(0, 120);
  }
  return "Imported Workspace";
}

function parseIsoMs(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

function toThreadEventItem(item: NativeSessionItem): ThreadEventItem {
  switch (item.type) {
    case "userMessage":
      return {
        type: "userMessage",
        id: item.id,
        content: item.content,
      };
    case "agentMessage":
      return {
        type: "agentMessage",
        id: item.id,
        text: item.text,
      };
    case "reasoning":
      return {
        type: "reasoning",
        id: item.id,
        summary: item.summary,
        content: item.content,
      };
    case "commandExecution":
      return {
        type: "commandExecution",
        id: item.id,
        command: item.command,
        cwd: item.cwd,
        status: item.status,
        approvalStatus: null,
        ...(item.aggregatedOutput !== undefined
          ? { aggregatedOutput: item.aggregatedOutput }
          : {}),
        ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
        ...(item.durationMs !== undefined
          ? { durationMs: item.durationMs }
          : {}),
      };
    case "toolCall":
      return {
        type: "toolCall",
        id: item.id,
        ...(item.server !== undefined ? { server: item.server } : {}),
        tool: item.tool,
        ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
        status: item.status,
        ...(item.result !== undefined ? { result: item.result } : {}),
        ...(item.error !== undefined ? { error: item.error } : {}),
        ...(item.durationMs !== undefined
          ? { durationMs: item.durationMs }
          : {}),
      };
    case "webSearch":
      return {
        type: "webSearch",
        id: item.id,
        queries: item.queries,
        resultText: item.resultText,
      };
    case "imageView":
      return {
        type: "imageView",
        id: item.id,
        path: item.path,
      };
  }
}

function deriveTitleFallback(
  transcript: NativeSessionTranscript,
  fallbackTitle: string | null,
): string | null {
  for (const turn of transcript.turns) {
    for (const item of turn.items) {
      if (item.type !== "userMessage") continue;
      const text = item.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(" ")
        .replace(/\s+/gu, " ")
        .trim();
      if (text.length > 0) {
        return text.slice(0, 200);
      }
    }
  }
  return fallbackTitle;
}

function resolveOrCreateProjectAndEnvironment(
  deps: AppDeps,
  args: {
    hostId: string;
    cwd: string;
    createdProjectIds: Set<string>;
  },
): { projectId: string; environmentId: string; projectCreated: boolean } {
  if (!isAbsoluteHostPath(args.cwd)) {
    const personal = ensurePersonalProject(deps.db);
    const existingEnv = findProjectEnvironmentByHostPath(
      deps.db,
      personal.id,
      args.hostId,
      args.cwd,
    );
    const env =
      existingEnv !== null && existingEnv.status !== "destroyed"
        ? existingEnv
        : createEnvironment(deps.db, deps.hub, {
            projectId: personal.id,
            hostId: args.hostId,
            path: args.cwd,
            status: "ready",
            providerOwnsPath: false,
            environmentProvider: {
              environmentProviderId:
                DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace,
              instanceKey: null,
              selection: {
                machine: { type: "existing", hostId: args.hostId },
                inputs: null,
              },
            },
          });
    return {
      projectId: personal.id,
      environmentId: env.id,
      projectCreated: false,
    };
  }

  const canonicalCwd = canonicalizeHostPath(args.cwd);
  const existingProject = getPublicProjectByLocalPathSource(deps.db, {
    type: "local_path",
    hostId: args.hostId,
    path: canonicalCwd,
  });

  const { project } =
    existingProject !== null
      ? { project: existingProject }
      : findOrCreateProjectByLocalPathSource(deps.db, deps.hub, {
          name: projectNameFromCwd(canonicalCwd),
          source: {
            type: "local_path",
            hostId: args.hostId,
            path: canonicalCwd,
          },
        });

  const projectCreated =
    existingProject === null && !args.createdProjectIds.has(project.id);
  if (projectCreated) {
    args.createdProjectIds.add(project.id);
  }

  const existingEnv = findProjectEnvironmentByHostPath(
    deps.db,
    project.id,
    args.hostId,
    canonicalCwd,
  );
  const environment =
    existingEnv !== null && existingEnv.status !== "destroyed"
      ? existingEnv
      : createEnvironment(deps.db, deps.hub, {
          projectId: project.id,
          hostId: args.hostId,
          path: canonicalCwd,
          status: "ready",
          providerOwnsPath: false,
          environmentProvider: {
            environmentProviderId:
              DEFAULT_ENVIRONMENT_PROVIDER_ID.projectCheckout,
            instanceKey: null,
            selection: {
              machine: { type: "existing", hostId: args.hostId },
              inputs: null,
            },
          },
        });

  return {
    projectId: project.id,
    environmentId: environment.id,
    projectCreated,
  };
}

async function resolveDefaultImportModel(
  deps: AppDeps,
  args: { hostId: string; providerId: string; cwd?: string },
): Promise<string | null> {
  try {
    const catalog = await resolveSystemProviderModels(deps, {
      hostId: args.hostId,
      providerId: args.providerId,
      ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
    });
    return (
      (catalog.models.find((model) => model.isDefault) ?? catalog.models[0])
        ?.model ?? null
    );
  } catch {
    return null;
  }
}

export async function commitSessionImport(
  deps: AppDeps,
  input: SessionImportCommitRequest,
  args: { createdByUserId: string; signal?: AbortSignal },
): Promise<SessionImportCommitResponse> {
  await deps.providerRegistry.whenRegistrationsSettled();
  const host = requireOnlineHost(deps, input.hostId);
  const { registration, artifact } = requireImportableProvider(
    deps,
    input.providerId,
  );
  const providerOptions = providerOptionsForHost(registration, host.id);

  const uniqueSelections = [
    ...new Map(
      input.sessions.map((selection) => [selection.sessionId, selection]),
    ).values(),
  ];

  const existingMap = findImportedThreadsByProviderThreadIds(deps.db, {
    hostId: host.id,
    providerId: registration.info.id,
    providerThreadIds: uniqueSelections.map((selection) => selection.sessionId),
  });

  const firstNewSelection = uniqueSelections.find(
    (selection) => !existingMap.has(selection.sessionId),
  );
  const defaultModel =
    firstNewSelection === undefined
      ? null
      : await resolveDefaultImportModel(deps, {
          hostId: host.id,
          providerId: registration.info.id,
          cwd: firstNewSelection.cwd,
        });

  const imported: SessionImportCommitSuccess[] = [];
  const failed: SessionImportCommitFailure[] = [];
  const createdProjectIds = new Set<string>();

  for (const selection of uniqueSelections) {
    if (args.signal?.aborted) {
      break;
    }
    const existing = existingMap.get(selection.sessionId);
    if (existing !== undefined) {
      imported.push({
        sessionId: selection.sessionId,
        threadId: existing.threadId,
        projectId: existing.projectId,
        projectCreated: false,
        alreadyImported: true,
      });
      continue;
    }

    try {
      const raw = await callPluginHostRpc(deps, {
        pluginId: registration.pluginId,
        contract: experimental_sessionImportHostContract,
        method: "nativeSessionImport.read",
        input: {
          providerId: registration.info.id,
          ...(providerOptions !== undefined ? { providerOptions } : {}),
          sessionId: selection.sessionId,
          ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
          cwd: selection.cwd,
        },
        hostId: host.id,
        signal: args.signal,
        timeoutMs: READ_TIMEOUT_MS,
        artifact,
      });
      const transcript = nativeSessionImportReadHostOutputSchema.parse(raw);

      const { projectId, environmentId, projectCreated } =
        resolveOrCreateProjectAndEnvironment(deps, {
          hostId: host.id,
          cwd: transcript.cwd || selection.cwd,
          createdProjectIds,
        });

      const now = Date.now();
      const firstTurnStart = transcript.turns.find(
        (turn) => turn.startedAtMs !== null,
      )?.startedAtMs;
      const lastTurnTime = [...transcript.turns]
        .reverse()
        .map((turn) => turn.completedAtMs ?? turn.startedAtMs)
        .find((ms): ms is number => ms !== null);

      const createdAt =
        parseIsoMs(transcript.createdAt) ??
        parseIsoMs(selection.createdAt) ??
        firstTurnStart ??
        now;
      const updatedAt = Math.max(
        createdAt,
        parseIsoMs(transcript.updatedAt) ??
          parseIsoMs(selection.updatedAt) ??
          lastTurnTime ??
          createdAt,
      );

      const title =
        transcript.title ??
        (typeof selection.title === "string" &&
        selection.title.trim().length > 0
          ? selection.title.trim()
          : null);
      const titleFallback = deriveTitleFallback(transcript, title);

      const turns: ImportedTurnRecord[] = transcript.turns.map((turn) => ({
        id: turn.id,
        status: turn.status,
        items: turn.items.map(toThreadEventItem),
      }));

      const persisted = createImportedThreadWithEvents(deps.db, deps.hub, {
        projectId,
        environmentId,
        hostId: host.id,
        providerId: registration.info.id,
        providerThreadId: transcript.sessionId,
        createdByUserId: args.createdByUserId,
        modelOverride: defaultModel,
        title,
        titleFallback,
        createdAt,
        updatedAt,
        turns,
      });

      imported.push({
        sessionId: selection.sessionId,
        threadId: persisted.threadId,
        projectId: persisted.projectId,
        projectCreated: !persisted.alreadyImported && projectCreated,
        alreadyImported: persisted.alreadyImported,
      });
    } catch (error) {
      if (args.signal?.aborted) {
        break;
      }
      failed.push({
        sessionId: selection.sessionId,
        error:
          error instanceof Error
            ? error.message
            : "Could not import native conversation.",
      });
    }
  }

  return { imported, failed };
}
