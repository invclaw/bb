import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createEnvironment,
  createImportedThreadWithEvents,
  createProject,
  findImportedThreadsByProviderThreadIds,
  getLastStoredProviderThreadId,
  getOwnerUserId,
  getThread,
  noopNotifier,
  upsertHost,
  type DbConnection,
} from "../src/index.js";
import { createMigratedConnection, listEvents } from "../src/testing.js";

describe("session import persistence and indexed duplicate lookup", () => {
  let db: DbConnection;

  beforeEach(() => {
    db = createMigratedConnection();
  });

  afterEach(() => {
    db.$client.close();
  });

  it("materializes imported thread events, resolves provider thread identity, and prevents duplicates", () => {
    const host = upsertHost(db, noopNotifier, { name: "local-machine" });
    const { project } = createProject(db, noopNotifier, {
      name: "Demo Repo",
      source: {
        type: "local_path",
        hostId: host.id,
        path: "/workspace/demo-repo",
      },
    });
    const env = createEnvironment(db, noopNotifier, {
      projectId: project.id,
      hostId: host.id,
      path: "/workspace/demo-repo",
      status: "ready",
      providerOwnsPath: false,
    });

    const ownerUserId = getOwnerUserId(db);
    const first = createImportedThreadWithEvents(db, noopNotifier, {
      projectId: project.id,
      environmentId: env.id,
      hostId: host.id,
      providerId: "test-agent",
      providerThreadId: "native-session-001",
      createdByUserId: ownerUserId,
      title: "Imported Conversation",
      titleFallback: "Fix failing test",
      createdAt: 1775000000000,
      updatedAt: 1775000060000,
      turns: [
        {
          id: "turn_1",
          status: "completed",
          items: [
            {
              type: "userMessage",
              id: "msg_1",
              content: [{ type: "text", text: "Fix failing test" }],
            },
            {
              type: "agentMessage",
              id: "msg_2",
              text: "Fixed the test assertion.",
            },
          ],
        },
      ],
    });

    expect(first.alreadyImported).toBe(false);
    expect(first.projectId).toBe(project.id);

    const storedThread = getThread(db, first.threadId);
    expect(storedThread?.status).toBe("idle");
    expect(storedThread?.title).toBe("Imported Conversation");
    expect(storedThread?.createdAt).toBe(1775000000000);
    expect(storedThread?.updatedAt).toBe(1775000060000);
    expect(getLastStoredProviderThreadId(db, first.threadId)).toBe(
      "native-session-001",
    );

    const storedEvents = listEvents(db, { threadId: first.threadId });
    expect(storedEvents.map((e) => e.type)).toEqual([
      "thread/identity",
      "turn/started",
      "item/completed",
      "item/completed",
      "turn/completed",
    ]);

    const found = findImportedThreadsByProviderThreadIds(db, {
      hostId: host.id,
      providerId: "test-agent",
      providerThreadIds: ["native-session-001", "native-session-999"],
    });
    expect(found.get("native-session-001")).toEqual({
      threadId: first.threadId,
      projectId: project.id,
    });
    expect(found.has("native-session-999")).toBe(false);

    const second = createImportedThreadWithEvents(db, noopNotifier, {
      projectId: project.id,
      environmentId: env.id,
      hostId: host.id,
      providerId: "test-agent",
      providerThreadId: "native-session-001",
      createdByUserId: ownerUserId,
      title: "Duplicate Attempt",
      titleFallback: null,
      createdAt: 1775000000000,
      updatedAt: 1775000060000,
      turns: [],
    });
    expect(second).toEqual({
      threadId: first.threadId,
      projectId: project.id,
      alreadyImported: true,
    });
  });
});
