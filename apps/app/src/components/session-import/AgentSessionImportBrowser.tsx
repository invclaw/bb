import { useEffect, useMemo, useRef, useState } from "react";
import type {
  SessionImportCommitFailure,
  SessionImportCommitRequest,
  SessionImportCommitResponse,
  SessionImportCommitSuccess,
  SessionImportListEntry,
  SessionImportProviderSummary,
} from "@bb/server-contract";
import { ActivityMotion } from "@bb/shared-ui/activity-motion";
import { Badge } from "@bb/shared-ui/badge";
import { Button } from "@bb/shared-ui/button";
import { Checkbox } from "@bb/shared-ui/checkbox";
import { Icon } from "@bb/shared-ui/icon";
import { Input } from "@bb/shared-ui/input";
import { cn } from "@bb/shared-ui/lib/utils";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb/shared-ui/select";
import { ProviderIcon } from "@/components/plugin/ProviderIcon";
import { useHosts } from "@/hooks/queries/host-queries";
import {
  useInvalidateSessionImportQueries,
  useSessionImportProviders,
  useSessionImportSessions,
} from "@/hooks/queries/session-import-queries";
import { formatRelativeTime } from "@/lib/relative-time";
import { commitSessionImport } from "@/lib/session-import-api";
import {
  chunkSessionEntries,
  filterNativeSessions,
  groupNativeSessions,
  SESSION_IMPORT_CHUNK_SIZE,
  type SessionImportSort,
} from "./agent-session-groups";
import { sessionImportI18n } from "./session-import-i18n";

interface ImportProgressState {
  completed: number;
  total: number;
  importedCount: number;
  failedCount: number;
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("name" in error)) {
    return false;
  }
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "CanceledError";
}

function formatImportError(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export interface AgentSessionImportBrowserProps {
  active: boolean;
  initialHostId?: string | null;
  initialProviderId?: string | null;
  singleProviderMode?: boolean;
  onImported?: (result: SessionImportCommitResponse) => void;
  onOpenThread?: (threadId: string) => void;
}

function providerIconSpec(provider: SessionImportProviderSummary) {
  return {
    id: provider.providerId,
    logoUrl: provider.logoUrl,
    ...(provider.icon ? { icon: { glyph: provider.icon } } : {}),
    ...(provider.iconTint ? { strings: { iconTint: provider.iconTint } } : {}),
  };
}

function formatSessionTime(
  value: string | null | undefined,
  now: number,
  locale: string,
): string {
  if (!value) return "";
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return "";
  return formatRelativeTime({ timestamp: ms, now, locale });
}

export function AgentSessionImportBrowser({
  active,
  initialHostId = null,
  initialProviderId = null,
  singleProviderMode = false,
  onImported,
  onOpenThread,
}: AgentSessionImportBrowserProps) {
  const { locale, t } = sessionImportI18n.useTranslate();
  const hostsQuery = useHosts();
  const onlineHosts = useMemo(
    () => (hostsQuery.data ?? []).filter((host) => host.status === "connected"),
    [hostsQuery.data],
  );

  const [selectedHostOverride, setSelectedHostOverride] = useState<
    string | null
  >(initialHostId);
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(
    initialProviderId,
  );
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SessionImportSort>("updated");
  const [hideImported, setHideImported] = useState(false);
  const [selectedSessions, setSelectedSessions] = useState<
    ReadonlyMap<string, SessionImportListEntry>
  >(() => new Map());
  const [lastOutcome, setLastOutcome] = useState<{
    importedCount: number;
    alreadyImportedCount: number;
    projectsCreatedCount: number;
    firstThreadId: string | null;
    failed: SessionImportCommitResponse["failed"];
    stopped: boolean;
  } | null>(null);
  const [importProgress, setImportProgress] =
    useState<ImportProgressState | null>(null);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [renderNow] = useState(() => Date.now());
  const abortControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortControllerRef.current?.abort();
    };
  }, []);

  const requestedHostId =
    selectedHostOverride ??
    (onlineHosts.length > 0 ? onlineHosts[0]?.id : undefined);

  const providersQuery = useSessionImportProviders({
    hostId: requestedHostId,
    enabled: active,
  });

  const resolvedHostId = providersQuery.data?.hostId ?? requestedHostId ?? null;
  const resolvedHostName =
    providersQuery.data?.hostName ??
    onlineHosts.find((host) => host.id === resolvedHostId)?.name ??
    null;
  const providers = useMemo(
    () => providersQuery.data?.providers ?? [],
    [providersQuery.data],
  );

  const activeProvider = useMemo(
    () =>
      selectedProviderId === null
        ? null
        : (providers.find(
            (provider) => provider.providerId === selectedProviderId,
          ) ?? null),
    [providers, selectedProviderId],
  );

  const effectiveSourceId = useMemo(() => {
    if (activeProvider === null || activeProvider.sources.length === 0) {
      return undefined;
    }
    if (
      selectedSourceId !== null &&
      activeProvider.sources.some((source) => source.id === selectedSourceId)
    ) {
      return selectedSourceId;
    }
    return activeProvider.sources[0]?.id;
  }, [activeProvider, selectedSourceId]);

  const sessionsQuery = useSessionImportSessions({
    hostId: resolvedHostId,
    providerId: activeProvider?.providerId ?? null,
    sourceId: effectiveSourceId,
    enabled: active && activeProvider !== null && resolvedHostId !== null,
  });

  const invalidateSessionImportQueries = useInvalidateSessionImportQueries();
  const isImporting = importProgress !== null;

  const allSessions = useMemo(() => {
    const pages = sessionsQuery.data?.pages ?? [];
    const byId = new Map<string, SessionImportListEntry>();
    for (const page of pages) {
      for (const session of page.sessions) {
        byId.set(session.sessionId, session);
      }
    }
    return [...byId.values()];
  }, [sessionsQuery.data]);

  const sessionsAvailable = sessionsQuery.data?.pages[0]?.available ?? true;

  const folders = useMemo(
    () => groupNativeSessions(allSessions),
    [allSessions],
  );

  const activeFolder = useMemo(
    () =>
      selectedFolderId === null
        ? null
        : (folders.find((folder) => folder.id === selectedFolderId) ?? null),
    [folders, selectedFolderId],
  );

  const filteredFolders = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return folders.filter((folder) => {
      if (hideImported && folder.importedCount === folder.sessions.length) {
        return false;
      }
      if (query.length === 0) return true;
      return (
        folder.name.toLocaleLowerCase().includes(query) ||
        folder.path.toLocaleLowerCase().includes(query) ||
        folder.sessions.some(
          (session) =>
            (session.title?.toLocaleLowerCase().includes(query) ?? false) ||
            session.sessionId.toLocaleLowerCase().includes(query),
        )
      );
    });
  }, [folders, hideImported, search]);

  const visibleSessions = useMemo(() => {
    if (activeFolder === null) return [];
    const filtered = filterNativeSessions(activeFolder.sessions, search, sort);
    return hideImported
      ? filtered.filter((entry) => !entry.imported)
      : filtered;
  }, [activeFolder, hideImported, search, sort]);

  const totalImportedCount = useMemo(
    () => allSessions.filter((entry) => entry.imported).length,
    [allSessions],
  );
  const totalUnimportedCount = allSessions.length - totalImportedCount;

  const resetScopeState = () => {
    setSelectedFolderId(null);
    setSearch("");
    setHideImported(false);
    setSelectedSessions(new Map());
    setLastOutcome(null);
    setCommitError(null);
  };

  const handleHostChange = (hostId: string) => {
    if (isImporting) return;
    setSelectedHostOverride(hostId);
    if (!singleProviderMode) {
      setSelectedProviderId(null);
    }
    setSelectedSourceId(null);
    resetScopeState();
  };

  const handleSelectProvider = (providerId: string) => {
    if (isImporting) return;
    setSelectedProviderId(providerId);
    setSelectedSourceId(null);
    resetScopeState();
  };

  const handleBackToAgents = () => {
    if (isImporting) return;
    setSelectedProviderId(null);
    setSelectedSourceId(null);
    resetScopeState();
  };

  const handleSourceChange = (sourceId: string) => {
    if (isImporting) return;
    setSelectedSourceId(sourceId);
    resetScopeState();
  };

  const toggleSession = (entry: SessionImportListEntry) => {
    if (entry.imported || isImporting) return;
    setSelectedSessions((current) => {
      const next = new Map(current);
      if (next.has(entry.sessionId)) {
        next.delete(entry.sessionId);
        return next;
      }
      next.set(entry.sessionId, entry);
      return next;
    });
  };

  const selectableAcrossFolders = useMemo(
    () =>
      filteredFolders.flatMap((folder) =>
        folder.sessions.filter((entry) => !entry.imported),
      ),
    [filteredFolders],
  );
  const selectableInFolderEntries = useMemo(
    () => visibleSessions.filter((entry) => !entry.imported),
    [visibleSessions],
  );

  const selectedAcrossFoldersCount = useMemo(
    () =>
      selectableAcrossFolders.filter((entry) =>
        selectedSessions.has(entry.sessionId),
      ).length,
    [selectableAcrossFolders, selectedSessions],
  );
  const selectedInFolderCount = useMemo(
    () =>
      selectableInFolderEntries.filter((entry) =>
        selectedSessions.has(entry.sessionId),
      ).length,
    [selectableInFolderEntries, selectedSessions],
  );

  const allAcrossFoldersSelected =
    selectableAcrossFolders.length > 0 &&
    selectedAcrossFoldersCount === selectableAcrossFolders.length;
  const allInFolderSelected =
    selectableInFolderEntries.length > 0 &&
    selectedInFolderCount === selectableInFolderEntries.length;

  const toggleSelectBatch = (
    candidates: readonly SessionImportListEntry[],
    currentlyAllSelected: boolean,
  ) => {
    if (isImporting) return;
    setSelectedSessions((current) => {
      const next = new Map(current);
      if (currentlyAllSelected) {
        for (const entry of candidates) {
          next.delete(entry.sessionId);
        }
        return next;
      }
      for (const entry of candidates) {
        next.set(entry.sessionId, entry);
      }
      return next;
    });
  };

  const toggleSelectAllAcrossFolders = () => {
    toggleSelectBatch(selectableAcrossFolders, allAcrossFoldersSelected);
  };

  const toggleSelectAllInFolder = () => {
    toggleSelectBatch(selectableInFolderEntries, allInFolderSelected);
  };

  const clearSelection = () => {
    if (isImporting) return;
    setSelectedSessions(new Map());
  };

  const handleStopImport = () => {
    abortControllerRef.current?.abort();
  };

  const handleRefresh = () => {
    if (isImporting) return;
    setCommitError(null);
    if (activeProvider === null) {
      void providersQuery.refetch();
    } else {
      void sessionsQuery.refetch();
    }
  };

  const handleCommit = async () => {
    if (
      resolvedHostId === null ||
      activeProvider === null ||
      selectedSessions.size === 0 ||
      abortControllerRef.current !== null
    ) {
      return;
    }
    setCommitError(null);
    setLastOutcome(null);

    const chosen = [...selectedSessions.values()];
    const chunks = chunkSessionEntries(chosen, SESSION_IMPORT_CHUNK_SIZE);
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const allImported: SessionImportCommitSuccess[] = [];
    const allFailed: SessionImportCommitFailure[] = [];
    let completedCount = 0;
    let newlyImportedTotal = 0;
    let alreadyImportedTotal = 0;
    let projectsCreatedTotal = 0;
    let stopped = false;
    let fatalError: string | null = null;

    setImportProgress({
      completed: 0,
      total: chosen.length,
      importedCount: 0,
      failedCount: 0,
    });

    for (const chunk of chunks) {
      if (controller.signal.aborted) {
        stopped = true;
        break;
      }

      const payload: SessionImportCommitRequest = {
        hostId: resolvedHostId,
        providerId: activeProvider.providerId,
        ...(effectiveSourceId ? { sourceId: effectiveSourceId } : {}),
        sessions: chunk.map((entry) => ({
          sessionId: entry.sessionId,
          cwd: entry.cwd,
          title: entry.title,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        })),
      };

      let response: SessionImportCommitResponse | null = null;
      let caughtError: unknown = null;
      let didThrow = false;
      try {
        response = await commitSessionImport(payload, controller.signal);
      } catch (error) {
        didThrow = true;
        caughtError = error;
      }

      if (didThrow) {
        if (controller.signal.aborted || isAbortError(caughtError)) {
          stopped = true;
        } else {
          fatalError = formatImportError(
            caughtError,
            t("importFailedFallback"),
          );
        }
        break;
      }

      if (response === null) {
        break;
      }

      allImported.push(...response.imported);
      allFailed.push(...response.failed);

      for (const item of response.imported) {
        if (item.alreadyImported) {
          alreadyImportedTotal += 1;
        } else {
          newlyImportedTotal += 1;
          if (item.projectCreated) {
            projectsCreatedTotal += 1;
          }
        }
      }

      completedCount += chunk.length;
      const importedIds = new Set(
        response.imported.map((item) => item.sessionId),
      );

      if (mountedRef.current) {
        setSelectedSessions((current) => {
          const next = new Map(current);
          for (const id of importedIds) {
            next.delete(id);
          }
          return next;
        });
        setImportProgress({
          completed: completedCount,
          total: chosen.length,
          importedCount: newlyImportedTotal,
          failedCount: allFailed.length,
        });
      }
    }

    abortControllerRef.current = null;

    if (allImported.length > 0 || stopped) {
      void invalidateSessionImportQueries();
    }

    if (!mountedRef.current) {
      return;
    }

    setImportProgress(null);

    if (fatalError !== null) {
      setCommitError(fatalError);
    }

    if (allImported.length > 0 || allFailed.length > 0 || stopped) {
      setLastOutcome({
        importedCount: newlyImportedTotal,
        alreadyImportedCount: alreadyImportedTotal,
        projectsCreatedCount: projectsCreatedTotal,
        firstThreadId: allImported[0]?.threadId ?? null,
        failed: allFailed,
        stopped,
      });
    }

    if (allImported.length > 0 || allFailed.length > 0) {
      onImported?.({
        imported: allImported,
        failed: allFailed,
      });
    }

    if (allImported.length > 0 || stopped) {
      const refetched = await sessionsQuery.refetch();
      if (mountedRef.current && refetched.data !== undefined) {
        const nowImportedIds = new Set<string>();
        for (const page of refetched.data.pages) {
          for (const session of page.sessions) {
            if (session.imported) {
              nowImportedIds.add(session.sessionId);
            }
          }
        }
        if (nowImportedIds.size > 0) {
          setSelectedSessions((current) => {
            let changed = false;
            const next = new Map(current);
            for (const id of nowImportedIds) {
              if (next.delete(id)) {
                changed = true;
              }
            }
            return changed ? next : current;
          });
        }
      }
    }
  };

  const isRefreshing =
    providersQuery.isFetching ||
    (activeProvider !== null && sessionsQuery.isFetching);
  const importPercent =
    importProgress !== null && importProgress.total > 0
      ? Math.min(
          100,
          Math.round((importProgress.completed / importProgress.total) * 100),
        )
      : 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div className="flex min-w-0 items-center gap-1.5 text-sm">
          {activeProvider === null ? (
            <span className="font-medium text-foreground">
              {singleProviderMode && selectedProviderId !== null
                ? t("loadingAgent")
                : t("localAgents")}
            </span>
          ) : (
            <>
              {!singleProviderMode ? (
                <>
                  <button
                    type="button"
                    disabled={isImporting}
                    onClick={handleBackToAgents}
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                  >
                    <Icon name="ArrowLeft" className="size-3.5" aria-hidden />
                    {t("backToAgents")}
                  </button>
                  <Icon
                    name="ChevronRight"
                    className="size-3.5 text-muted-foreground"
                    aria-hidden
                  />
                </>
              ) : null}
              {activeFolder === null ? (
                <span className="inline-flex min-w-0 items-center gap-2 font-medium text-foreground">
                  <ProviderIcon
                    providerKind="agent"
                    provider={providerIconSpec(activeProvider)}
                    className="size-4"
                  />
                  <span className="truncate">{activeProvider.displayName}</span>
                </span>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedFolderId(null);
                      setSearch("");
                    }}
                    className="inline-flex min-w-0 items-center gap-1.5 truncate rounded-md px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
                  >
                    <ProviderIcon
                      providerKind="agent"
                      provider={providerIconSpec(activeProvider)}
                      className="size-3.5"
                    />
                    <span className="truncate">
                      {activeProvider.displayName}
                    </span>
                  </button>
                  <Icon
                    name="ChevronRight"
                    className="size-3.5 text-muted-foreground"
                    aria-hidden
                  />
                  <span className="truncate font-medium text-foreground">
                    {activeFolder.name}
                  </span>
                </>
              )}
            </>
          )}
        </div>

        <div className="flex items-center gap-2">
          {onlineHosts.length > 1 && resolvedHostId !== null ? (
            <Select
              value={resolvedHostId}
              onValueChange={handleHostChange}
              disabled={isImporting}
            >
              <SelectTrigger
                className="h-8 w-44 text-xs"
                aria-label={t("selectMachineAria")}
              >
                <Icon name="Laptop" className="mr-1.5 size-3.5" aria-hidden />
                <SelectValue placeholder={t("selectMachinePlaceholder")} />
              </SelectTrigger>
              <SelectContent>
                {onlineHosts.map((host) => (
                  <SelectItem key={host.id} value={host.id}>
                    {host.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : resolvedHostName ? (
            <Badge variant="secondary" className="gap-1 font-normal">
              <Icon name="Laptop" className="size-3" aria-hidden />
              {resolvedHostName}
            </Badge>
          ) : null}

          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isRefreshing || isImporting}
            onClick={handleRefresh}
          >
            {isRefreshing ? (
              <ActivityMotion
                motion="spin"
                icon="Spinner"
                iconClassName="size-3.5"
                aria-hidden
              />
            ) : (
              <Icon name="FolderSync" className="size-3.5" aria-hidden />
            )}
            {t("refresh")}
          </Button>
        </div>
      </div>

      {activeProvider !== null ? (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-48 flex-1">
            <Icon
              name="Search"
              className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={
                activeFolder === null
                  ? t("filterFoldersPlaceholder")
                  : t("searchFolderPlaceholder")
              }
              aria-label={t("searchAria")}
              className="h-8 pl-8 text-xs"
            />
          </div>

          {activeProvider.sources.length > 1 &&
          effectiveSourceId !== undefined ? (
            <Select
              value={effectiveSourceId}
              onValueChange={handleSourceChange}
              disabled={isImporting}
            >
              <SelectTrigger
                className="h-8 max-w-52 text-xs"
                aria-label={t("selectHomeAria")}
              >
                <SelectValue placeholder={t("historySourcePlaceholder")} />
              </SelectTrigger>
              <SelectContent>
                {activeProvider.sources.map((source) => (
                  <SelectItem key={source.id} value={source.id}>
                    {source.configured
                      ? t("activeSourcePath", { path: source.path })
                      : source.path}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}

          {activeFolder !== null ? (
            <Select
              value={sort}
              onValueChange={(value) => setSort(value as SessionImportSort)}
            >
              <SelectTrigger
                className="h-8 w-36 text-xs"
                aria-label={t("sortAria")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="updated">{t("sortUpdated")}</SelectItem>
                <SelectItem value="created">{t("sortCreated")}</SelectItem>
              </SelectContent>
            </Select>
          ) : null}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-background">
        {activeProvider === null ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            {providersQuery.isPending ? (
              <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
                <ActivityMotion
                  motion="spin"
                  icon="Spinner"
                  iconClassName="size-4"
                  aria-hidden
                />
                {singleProviderMode
                  ? t("loadingAgentConversations")
                  : t("scanningLocalStores")}
              </div>
            ) : providersQuery.isError ? (
              <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
                <Icon
                  name="AlertCircle"
                  className="size-6 text-destructive"
                  aria-hidden
                />
                <p className="text-sm text-muted-foreground">
                  {providersQuery.error instanceof Error
                    ? providersQuery.error.message
                    : t("scanErrorFallback")}
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void providersQuery.refetch()}
                >
                  {t("tryAgain")}
                </Button>
              </div>
            ) : resolvedHostId === null ? (
              <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
                <Icon
                  name="Laptop"
                  className="size-6 text-muted-foreground"
                  aria-hidden
                />
                <p className="text-sm font-medium text-foreground">
                  {t("noOnlineMachineTitle")}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t("noOnlineMachineDesc")}
                </p>
              </div>
            ) : singleProviderMode ? (
              <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
                <Icon
                  name="MessageSquare"
                  className="size-6 text-muted-foreground"
                  aria-hidden
                />
                <p className="text-sm font-medium text-foreground">
                  {t("notAvailableTitle")}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t("notAvailableDesc")}
                </p>
              </div>
            ) : providers.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
                <Icon
                  name="MessageSquare"
                  className="size-6 text-muted-foreground"
                  aria-hidden
                />
                <p className="text-sm font-medium text-foreground">
                  {t("noStoresTitle")}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t("noStoresDesc")}
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-border">
                {providers.map((provider) => {
                  const hasSources = provider.sources.length > 0;
                  return (
                    <li key={provider.providerId}>
                      <button
                        type="button"
                        disabled={!hasSources}
                        onClick={() =>
                          handleSelectProvider(provider.providerId)
                        }
                        className={cn(
                          "flex w-full items-center gap-3 px-4 py-3 text-left transition-colors",
                          hasSources
                            ? "hover:bg-state-hover"
                            : "cursor-not-allowed opacity-60",
                        )}
                      >
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-surface-recessed">
                          <ProviderIcon
                            providerKind="agent"
                            provider={providerIconSpec(provider)}
                            className="size-4"
                          />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-foreground">
                            {provider.displayName}
                          </span>
                          <span className="block truncate font-mono text-xs text-muted-foreground">
                            {hasSources
                              ? provider.sources.length === 1
                                ? provider.sources[0]?.path
                                : t("localHistoryStoresCount", {
                                    count: provider.sources.length,
                                  })
                              : t("noLocalHistoryDir")}
                          </span>
                        </span>
                        {hasSources ? (
                          <Icon
                            name="ChevronRight"
                            className="size-4 shrink-0 text-muted-foreground"
                            aria-hidden
                          />
                        ) : (
                          <Badge variant="outline" className="font-normal">
                            {t("emptyBadge")}
                          </Badge>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : sessionsQuery.isPending ? (
          <div className="flex flex-1 items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
            <ActivityMotion
              motion="spin"
              icon="Spinner"
              iconClassName="size-4"
              aria-hidden
            />
            {t("readingIndex", { name: activeProvider.displayName })}
          </div>
        ) : sessionsQuery.isError ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-center">
            <Icon
              name="AlertCircle"
              className="size-6 text-destructive"
              aria-hidden
            />
            <p className="text-sm text-muted-foreground">
              {sessionsQuery.error instanceof Error
                ? sessionsQuery.error.message
                : t("readErrorFallback")}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void sessionsQuery.refetch()}
            >
              {t("tryAgain")}
            </Button>
          </div>
        ) : !sessionsAvailable || allSessions.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
            <Icon
              name="Folder"
              className="size-6 text-muted-foreground"
              aria-hidden
            />
            <p className="text-sm font-medium text-foreground">
              {t("noConversationsTitle")}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("noConversationsDesc", { name: activeProvider.displayName })}
            </p>
          </div>
        ) : activeFolder === null ? (
          <>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-2 text-xs">
              {selectableAcrossFolders.length > 0 ? (
                <label
                  className={cn(
                    "flex min-w-0 items-center gap-3",
                    isImporting
                      ? "cursor-default text-muted-foreground"
                      : "cursor-pointer text-foreground",
                  )}
                >
                  <Checkbox
                    checked={allAcrossFoldersSelected}
                    disabled={isImporting}
                    onCheckedChange={toggleSelectAllAcrossFolders}
                    aria-label={t("selectAllConversationsAria")}
                  />
                  <span className="font-medium">
                    {allAcrossFoldersSelected
                      ? t("allSelectedCount", {
                          count: selectedAcrossFoldersCount,
                        })
                      : t("selectAllCount", {
                          count: selectableAcrossFolders.length,
                        })}
                  </span>
                </label>
              ) : (
                <span className="inline-flex items-center gap-2 font-medium text-success">
                  <Icon name="CircleCheck" className="size-4" aria-hidden />
                  {t("allConversationsImportedCount", {
                    count: allSessions.length,
                  })}
                </span>
              )}
              <div className="flex shrink-0 items-center gap-3">
                {totalImportedCount > 0 && totalUnimportedCount > 0 ? (
                  <span className="inline-flex items-center gap-1.5 tabular-nums text-muted-foreground">
                    <Icon
                      name="CircleCheck"
                      className="size-3.5 text-success"
                      aria-hidden
                    />
                    {t("importedProgressFraction", {
                      imported: totalImportedCount,
                      total: allSessions.length,
                    })}
                  </span>
                ) : totalImportedCount === 0 ? (
                  <span className="tabular-nums text-muted-foreground">
                    {allSessions.length === 1
                      ? t("conversationCountOne")
                      : t("conversationCountMany", {
                          count: allSessions.length,
                        })}
                  </span>
                ) : null}
                {totalImportedCount > 0 && totalUnimportedCount > 0 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => setHideImported((current) => !current)}
                  >
                    {hideImported ? t("showImported") : t("hideImported")}
                  </Button>
                ) : null}
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {filteredFolders.length === 0 ? (
                <div className="px-6 py-10 text-center text-sm text-muted-foreground">
                  {search.trim().length > 0
                    ? t("noFoldersMatch", { query: search })
                    : t("allFoldersImported")}
                </div>
              ) : (
                <ul className="divide-y divide-border">
                  {filteredFolders.map((folder) => {
                    const selectedInFolder = folder.sessions.filter((session) =>
                      selectedSessions.has(session.sessionId),
                    ).length;
                    const remainingInFolder =
                      folder.sessions.length - folder.importedCount;
                    const folderAllImported =
                      folder.sessions.length > 0 && remainingInFolder === 0;
                    return (
                      <li key={folder.id}>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedFolderId(folder.id);
                            setSearch("");
                          }}
                          className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-state-hover"
                        >
                          <Icon
                            name={folderAllImported ? "CircleCheck" : "Folder"}
                            className={cn(
                              "size-4 shrink-0",
                              folderAllImported
                                ? "text-success"
                                : "text-muted-foreground",
                            )}
                            aria-hidden
                          />
                          <span className="min-w-0 flex-1">
                            <span
                              className={cn(
                                "block truncate text-sm font-medium",
                                folderAllImported
                                  ? "text-muted-foreground"
                                  : "text-foreground",
                              )}
                            >
                              {folder.name}
                            </span>
                            <span className="block truncate font-mono text-xs text-muted-foreground">
                              {folder.path}
                            </span>
                          </span>
                          <span className="flex shrink-0 items-center gap-2">
                            {selectedInFolder > 0 ? (
                              <Badge variant="default">
                                {t("selectedBadge", {
                                  count: selectedInFolder,
                                })}
                              </Badge>
                            ) : null}
                            {folderAllImported ? (
                              <span className="inline-flex items-center gap-1 text-xs font-medium text-success">
                                {t("allFolderImportedCount", {
                                  count: folder.sessions.length,
                                })}
                              </span>
                            ) : folder.importedCount > 0 ? (
                              <>
                                <span className="text-xs tabular-nums text-muted-foreground">
                                  {t("folderImportedFraction", {
                                    imported: folder.importedCount,
                                    total: folder.sessions.length,
                                  })}
                                </span>
                                <Badge
                                  variant="secondary"
                                  className="font-normal tabular-nums"
                                >
                                  {t("newBadge", { count: remainingInFolder })}
                                </Badge>
                              </>
                            ) : (
                              <Badge
                                variant="secondary"
                                className="font-normal tabular-nums"
                              >
                                {folder.sessions.length === 1
                                  ? t("conversationCountOne")
                                  : t("conversationCountMany", {
                                      count: folder.sessions.length,
                                    })}
                              </Badge>
                            )}
                            <Icon
                              name="ChevronRight"
                              className="size-4 text-muted-foreground"
                              aria-hidden
                            />
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {sessionsQuery.hasNextPage ? (
                <div className="border-t border-border p-3 text-center">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={sessionsQuery.isFetchingNextPage || isImporting}
                    onClick={() => void sessionsQuery.fetchNextPage()}
                  >
                    {sessionsQuery.isFetchingNextPage
                      ? t("loadingMore")
                      : t("loadMoreConversations")}
                  </Button>
                </div>
              ) : null}
            </div>
          </>
        ) : (
          <>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-2 text-xs">
              {selectableInFolderEntries.length > 0 ? (
                <label
                  className={cn(
                    "flex min-w-0 flex-1 items-center gap-3",
                    isImporting
                      ? "cursor-default text-muted-foreground"
                      : "cursor-pointer text-foreground",
                  )}
                >
                  <Checkbox
                    checked={allInFolderSelected}
                    disabled={isImporting}
                    onCheckedChange={toggleSelectAllInFolder}
                    aria-label={t("selectAllInFolderAria")}
                  />
                  <span className="shrink-0 font-medium">
                    {allInFolderSelected
                      ? t("allSelectedCount", {
                          count: selectedInFolderCount,
                        })
                      : t("selectAllCount", {
                          count: selectableInFolderEntries.length,
                        })}
                  </span>
                  <span className="min-w-0 truncate font-mono text-muted-foreground">
                    {activeFolder.path}
                  </span>
                </label>
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <Icon
                    name="CircleCheck"
                    className="size-4 shrink-0 text-success"
                    aria-hidden
                  />
                  <span className="shrink-0 font-medium text-success">
                    {t("allFolderImportedCount", {
                      count: activeFolder.sessions.length,
                    })}
                  </span>
                  <span className="min-w-0 truncate font-mono text-muted-foreground">
                    {activeFolder.path}
                  </span>
                </div>
              )}
              <div className="flex shrink-0 items-center gap-3">
                {activeFolder.importedCount > 0 &&
                selectableInFolderEntries.length > 0 ? (
                  <span className="inline-flex items-center gap-1.5 tabular-nums text-muted-foreground">
                    <Icon
                      name="CircleCheck"
                      className="size-3.5 text-success"
                      aria-hidden
                    />
                    {t("importedProgressFraction", {
                      imported: activeFolder.importedCount,
                      total: activeFolder.sessions.length,
                    })}
                  </span>
                ) : null}
                {activeFolder.importedCount > 0 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => setHideImported((current) => !current)}
                  >
                    {hideImported ? t("showImported") : t("hideImported")}
                  </Button>
                ) : null}
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {visibleSessions.length === 0 ? (
                <div className="px-6 py-10 text-center text-sm text-muted-foreground">
                  {search.trim().length > 0
                    ? t("noConversationsMatch", { query: search })
                    : t("allFolderConversationsImported")}
                </div>
              ) : (
                <ul className="divide-y divide-border">
                  {visibleSessions.map((entry) => {
                    const isSelected = selectedSessions.has(entry.sessionId);
                    const timeLabel = formatSessionTime(
                      sort === "created"
                        ? (entry.createdAt ?? entry.updatedAt)
                        : (entry.updatedAt ?? entry.createdAt),
                      renderNow,
                      locale,
                    );
                    return (
                      <li key={entry.sessionId}>
                        <div
                          className={cn(
                            "flex items-center gap-3 px-4 py-2.5 transition-colors",
                            entry.imported
                              ? "bg-muted/20 text-muted-foreground"
                              : isSelected
                                ? "bg-state-active/60"
                                : "hover:bg-state-hover",
                          )}
                        >
                          {entry.imported ? (
                            <div
                              className="flex min-w-0 flex-1 items-center gap-3"
                              title={entry.sessionId}
                            >
                              <Icon
                                name="CircleCheck"
                                className="size-4 shrink-0 text-success"
                                aria-label={t("importedLabel")}
                              />
                              <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
                                {entry.title ?? t("untitledConversation")}
                              </span>
                            </div>
                          ) : (
                            <label
                              title={entry.sessionId}
                              className={cn(
                                "flex min-w-0 flex-1 items-center gap-3",
                                isImporting
                                  ? "cursor-default"
                                  : "cursor-pointer",
                              )}
                            >
                              <Checkbox
                                checked={isSelected}
                                disabled={isImporting}
                                onCheckedChange={() => toggleSession(entry)}
                                aria-label={
                                  entry.title ??
                                  t("conversationAria", { id: entry.sessionId })
                                }
                              />
                              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                                {entry.title ?? t("untitledConversation")}
                              </span>
                            </label>
                          )}
                          <span className="flex shrink-0 items-center gap-2">
                            {entry.imported ? (
                              <>
                                <span className="text-xs font-medium text-success">
                                  {t("importedLabel")}
                                </span>
                                {onOpenThread && entry.importedThreadId ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                                    onClick={() =>
                                      onOpenThread(entry.importedThreadId!)
                                    }
                                  >
                                    {t("openThread")}
                                  </Button>
                                ) : null}
                              </>
                            ) : null}
                            {timeLabel ? (
                              <span className="w-16 text-right text-xs tabular-nums text-muted-foreground">
                                {timeLabel}
                              </span>
                            ) : null}
                          </span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              {sessionsQuery.hasNextPage ? (
                <div className="border-t border-border p-3 text-center">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={sessionsQuery.isFetchingNextPage || isImporting}
                    onClick={() => void sessionsQuery.fetchNextPage()}
                  >
                    {sessionsQuery.isFetchingNextPage
                      ? t("loadingMore")
                      : t("loadMoreConversations")}
                  </Button>
                </div>
              ) : null}
            </div>
          </>
        )}
      </div>

      {importProgress !== null ? (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-surface-recessed px-3 py-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <ActivityMotion
                motion="spin"
                icon="Spinner"
                iconClassName="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden
              />
              <span className="truncate font-medium text-foreground">
                {t("importingConversations")}
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {importProgress.completed} / {importProgress.total}
                {importProgress.failedCount > 0
                  ? t("progressFailedSuffix", {
                      count: importProgress.failedCount,
                    })
                  : ""}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="tabular-nums text-muted-foreground">
                {importPercent}%
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 gap-1 px-2 text-xs"
                onClick={handleStopImport}
              >
                <Icon
                  name="Square"
                  className="size-2.5 fill-current"
                  aria-hidden
                />
                {t("stop")}
              </Button>
            </div>
          </div>
          <div
            role="progressbar"
            aria-label={t("progressAria")}
            aria-valuemin={0}
            aria-valuemax={importProgress.total}
            aria-valuenow={importProgress.completed}
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-200"
              style={{ width: `${importPercent}%` }}
            />
          </div>
        </div>
      ) : null}

      {commitError ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <Icon name="AlertCircle" className="size-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">{commitError}</span>
        </div>
      ) : null}

      {lastOutcome ? (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-surface-recessed px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Icon
                name={
                  lastOutcome.failed.length > 0
                    ? "AlertCircle"
                    : lastOutcome.stopped && lastOutcome.importedCount === 0
                      ? "AlertCircle"
                      : "CircleCheck"
                }
                className={cn(
                  "size-4 shrink-0",
                  lastOutcome.failed.length > 0
                    ? "text-destructive"
                    : lastOutcome.stopped && lastOutcome.importedCount === 0
                      ? "text-muted-foreground"
                      : "text-success",
                )}
                aria-hidden
              />
              <span className="text-foreground">
                {lastOutcome.stopped
                  ? lastOutcome.importedCount > 0
                    ? lastOutcome.importedCount === 1
                      ? t("stoppedImportedOne")
                      : t("stoppedImportedMany", {
                          count: lastOutcome.importedCount,
                        })
                    : lastOutcome.alreadyImportedCount > 0
                      ? t("stoppedAlreadyImported", {
                          count: lastOutcome.alreadyImportedCount,
                        })
                      : t("importStopped")
                  : lastOutcome.importedCount > 0
                    ? lastOutcome.importedCount === 1
                      ? t("importedOne")
                      : t("importedMany", {
                          count: lastOutcome.importedCount,
                        })
                    : lastOutcome.alreadyImportedCount > 0
                      ? t("alreadyImportedCount", {
                          count: lastOutcome.alreadyImportedCount,
                        })
                      : t("noNewImported")}
                {lastOutcome.projectsCreatedCount > 0
                  ? lastOutcome.projectsCreatedCount === 1
                    ? t("createdProjectsOneSuffix")
                    : t("createdProjectsManySuffix", {
                        count: lastOutcome.projectsCreatedCount,
                      })
                  : ""}
                {lastOutcome.failed.length > 0
                  ? t("failedRetrySuffix", {
                      count: lastOutcome.failed.length,
                    })
                  : ""}
              </span>
            </div>
            {onOpenThread && lastOutcome.firstThreadId ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={() => onOpenThread(lastOutcome.firstThreadId!)}
              >
                {t("openConversation")}
              </Button>
            ) : null}
          </div>
          {lastOutcome.failed.length > 0 ? (
            <ul className="space-y-1 border-t border-border/70 pt-1.5 text-destructive">
              {lastOutcome.failed.slice(0, 5).map((item) => (
                <li key={item.sessionId} className="truncate font-mono">
                  {item.sessionId}: {item.error}
                </li>
              ))}
              {lastOutcome.failed.length > 5 ? (
                <li className="text-muted-foreground">
                  {t("andMoreFailures", {
                    count: lastOutcome.failed.length - 5,
                  })}
                </li>
              ) : null}
            </ul>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <p className="text-xs text-muted-foreground">
          {importProgress !== null
            ? t("footerImporting")
            : selectedSessions.size > 0
              ? t("footerSelected", { count: selectedSessions.size })
              : t("footerReadOnly")}
        </p>

        <div className="flex items-center gap-2">
          {selectedSessions.size > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isImporting}
              onClick={clearSelection}
            >
              {t("clear")}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={
              selectedSessions.size === 0 ||
              activeProvider === null ||
              resolvedHostId === null ||
              isImporting
            }
            onClick={() => void handleCommit()}
          >
            {isImporting ? (
              <ActivityMotion
                motion="spin"
                icon="Spinner"
                iconClassName="size-3.5"
                aria-hidden
              />
            ) : (
              <Icon name="Download" className="size-3.5" aria-hidden />
            )}
            {importProgress !== null
              ? t("importingProgressButton", {
                  completed: importProgress.completed,
                  total: importProgress.total,
                })
              : selectedSessions.size > 0
                ? t("importSelectedCount", { count: selectedSessions.size })
                : t("importSelected")}
          </Button>
        </div>
      </div>
    </div>
  );
}
