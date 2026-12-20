import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  threadScope,
  turnScope,
  type ThreadEventItem,
  type ThreadEventTurnStatus,
} from "@bb/domain";
import type {
  DbConnection,
  DbQueryConnection,
} from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import { createThreadId } from "../ids.js";
import { environments, events, projects, threads } from "../schema.js";
import {
  appendStoredThreadEventsInTransaction,
  type AppendStoredThreadEventArgs,
} from "./events.js";
import { queryInSqliteVariableBatches } from "./sqlite-variable-batches.js";
import { upsertThreadTitleSearchSegments } from "./threads.js";

export interface ImportedThreadLookupMatch {
  threadId: string;
  projectId: string;
}

export interface FindImportedThreadsByProviderThreadIdsArgs {
  hostId: string;
  providerId: string;
  providerThreadIds: readonly string[];
}

export function findImportedThreadsByProviderThreadIds(
  db: DbQueryConnection,
  args: FindImportedThreadsByProviderThreadIdsArgs,
): Map<string, ImportedThreadLookupMatch> {
  const uniqueIds = [
    ...new Set(args.providerThreadIds.filter((id) => id.length > 0)),
  ];
  if (uniqueIds.length === 0) {
    return new Map();
  }

  const findImportedThreadsBatch = (batch: readonly string[]) =>
    db
      .select({
        providerThreadId: events.providerThreadId,
        threadId: threads.id,
        projectId: threads.projectId,
        createdAt: events.createdAt,
      })
      .from(events)
      .innerJoin(threads, eq(threads.id, events.threadId))
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .innerJoin(environments, eq(environments.id, threads.environmentId))
      .where(
        and(
          eq(events.type, "thread/identity"),
          inArray(events.providerThreadId, batch),
          eq(threads.providerId, args.providerId),
          isNull(threads.deletedAt),
          isNull(projects.deletedAt),
          eq(environments.hostId, args.hostId),
        ),
      )
      .all();

  const rows = queryInSqliteVariableBatches({
    dedupeKey: (value) => value,
    fixedVariableCount: 3,
    variableCountPerValue: 1,
    values: uniqueIds,
    queryBatch: findImportedThreadsBatch,
  });

  rows.sort(
    (left, right) =>
      left.createdAt - right.createdAt ||
      left.threadId.localeCompare(right.threadId),
  );

  const result = new Map<string, ImportedThreadLookupMatch>();
  for (const row of rows) {
    if (row.providerThreadId === null || result.has(row.providerThreadId)) {
      continue;
    }
    result.set(row.providerThreadId, {
      threadId: row.threadId,
      projectId: row.projectId,
    });
  }
  return result;
}

export interface ImportedTurnRecord {
  id: string;
  status: ThreadEventTurnStatus;
  items: readonly ThreadEventItem[];
}

export interface CreateImportedThreadWithEventsInput {
  projectId: string;
  environmentId: string;
  hostId: string;
  providerId: string;
  providerThreadId: string;
  createdByUserId: string;
  title: string | null;
  titleFallback: string | null;
  modelOverride?: string | null;
  createdAt: number;
  updatedAt: number;
  turns: readonly ImportedTurnRecord[];
}

export interface CreateImportedThreadWithEventsResult {
  threadId: string;
  projectId: string;
  alreadyImported: boolean;
}

export function createImportedThreadWithEvents(
  db: DbConnection,
  notifier: DbNotifier,
  input: CreateImportedThreadWithEventsInput,
): CreateImportedThreadWithEventsResult {
  const outcome = db.transaction(
    (tx) => {
      const existing = findImportedThreadsByProviderThreadIds(tx, {
        hostId: input.hostId,
        providerId: input.providerId,
        providerThreadIds: [input.providerThreadId],
      }).get(input.providerThreadId);
      if (existing !== undefined) {
        return {
          threadId: existing.threadId,
          projectId: existing.projectId,
          alreadyImported: true as const,
          lastSequence: 0,
          eventTypes: [] as AppendStoredThreadEventArgs["type"][],
        };
      }

      const now = Date.now();
      const createdAt =
        Number.isFinite(input.createdAt) && input.createdAt > 0
          ? Math.floor(input.createdAt)
          : now;
      const updatedAt =
        Number.isFinite(input.updatedAt) && input.updatedAt >= createdAt
          ? Math.floor(input.updatedAt)
          : Math.max(createdAt, now);

      const threadId = createThreadId();
      tx.insert(threads)
        .values({
          id: threadId,
          projectId: input.projectId,
          environmentId: input.environmentId,
          providerId: input.providerId,
          modelOverride: input.modelOverride ?? null,
          title: input.title,
          titleFallback: input.titleFallback,
          sectionId: null,
          pinnedAt: null,
          pinSortKey: null,
          status: "idle",
          statusChangedAt: updatedAt,
          startupContext: null,
          parentThreadId: null,
          sourceThreadId: null,
          lifecycleOwnerThreadId: null,
          originKind: null,
          originPluginId: null,
          createdByUserId: input.createdByUserId,
          visibility: "visible",
          parentNotifications: "auto",
          lastReadAt: updatedAt,
          latestAttentionAt: updatedAt,
          createdAt,
          updatedAt,
        })
        .run();

      upsertThreadTitleSearchSegments(tx, {
        threadId,
        title: input.title,
        titleFallback: input.titleFallback,
        updatedAt,
      });

      const eventInputs: AppendStoredThreadEventArgs[] = [
        {
          threadId,
          environmentId: input.environmentId,
          providerThreadId: input.providerThreadId,
          scope: threadScope(),
          type: "thread/identity",
          data: {
            providerThreadId: input.providerThreadId,
          },
        },
      ];

      for (const turn of input.turns) {
        const scope = turnScope(turn.id);
        eventInputs.push({
          threadId,
          environmentId: input.environmentId,
          providerThreadId: input.providerThreadId,
          scope,
          type: "turn/started",
          data: {
            providerThreadId: input.providerThreadId,
          },
        });
        for (const item of turn.items) {
          eventInputs.push({
            threadId,
            environmentId: input.environmentId,
            providerThreadId: input.providerThreadId,
            scope,
            type: "item/completed",
            data: {
              providerThreadId: input.providerThreadId,
              item,
            },
          });
        }
        eventInputs.push({
          threadId,
          environmentId: input.environmentId,
          providerThreadId: input.providerThreadId,
          scope,
          type: "turn/completed",
          data: {
            providerThreadId: input.providerThreadId,
            status: turn.status,
          },
        });
      }

      const sequences = appendStoredThreadEventsInTransaction(tx, eventInputs);
      return {
        threadId,
        projectId: input.projectId,
        alreadyImported: false as const,
        lastSequence: sequences.at(-1) ?? 0,
        eventTypes: [...new Set(eventInputs.map((entry) => entry.type))],
      };
    },
    { behavior: "immediate" },
  );

  if (!outcome.alreadyImported) {
    notifier.notifyThread(outcome.threadId, ["thread-created"], {
      projectId: outcome.projectId,
    });
    notifier.notifyProject(outcome.projectId, ["threads-changed"]);
    if (outcome.lastSequence > 0) {
      notifier.notifyThread(outcome.threadId, ["events-appended"], {
        eventTypes: outcome.eventTypes,
        timelineSequence: outcome.lastSequence,
      });
    }
  }

  return {
    threadId: outcome.threadId,
    projectId: outcome.projectId,
    alreadyImported: outcome.alreadyImported,
  };
}
