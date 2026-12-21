// @vitest-environment jsdom

import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import type {
  SidebarBootstrapResponse,
  SidebarThreadPageResponse,
} from "@bb/server-contract";
import { createDeferredPromise } from "@bb/test-helpers";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { makeThreadListEntry } from "@bb/test-helpers/domain-fixtures";
import {
  makeSidebarBootstrapResponse,
  makeProjectWithThreadsResponse,
} from "@/test/fixtures/projects";
import { sdk } from "@/lib/sdk";
import {
  compactSidebarNavigationQueryKey,
  compactSidebarPagesQueryKey,
  sidebarNavigationQueryKey,
} from "./query-keys";
import { useCompactSidebarPages } from "./compact-sidebar-pages";

vi.mock("@/lib/sdk", () => ({
  sdk: { threads: { sidebarPage: vi.fn() } },
}));

afterEach(() => {
  vi.mocked(sdk.threads.sidebarPage).mockReset();
});

it("loads lazily, retries failed requests, and keeps loaded pages when the bootstrap cursor changes", async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const projectId = "proj_personal";
  const thread = (id: string) => makeThreadListEntry({ id, projectId });
  const first = thread("thr_first");
  const next = thread("thr_next");
  const last = thread("thr_last");
  const makeNavigation = (nextCursor: string) => ({
    ...makeSidebarBootstrapResponse({
      personalProject: makeProjectWithThreadsResponse({
        id: projectId,
        threads: [first],
      }),
    }),
    page: { nextCursor, hasUnread: false, pendingCount: 0 },
  });
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const navigation = makeNavigation("start");
  queryClient.setQueryData(compactSidebarNavigationQueryKey(), navigation);
  const { result, rerender, unmount } = renderHook(
    ({ data }) => useCompactSidebarPages(data),
    { wrapper, initialProps: { data: navigation } },
  );
  const ids = () =>
    result.current.data?.personalProject.threads.map(({ id }) => id);
  try {
    expect(ids()).toEqual([first.id]);
    expect(result.current.hasNextPage).toBe(true);
    expect(sdk.threads.sidebarPage).not.toHaveBeenCalled();

    vi.mocked(sdk.threads.sidebarPage)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ threads: [first, next], nextCursor: "last" })
      .mockResolvedValueOnce({ threads: [last], nextCursor: null })
      .mockResolvedValueOnce({ threads: [next], nextCursor: "moved-last" })
      .mockResolvedValueOnce({ threads: [last], nextCursor: null });

    await act(() => result.current.fetchNextPage());
    await waitFor(() => expect(result.current.isFetchNextPageError).toBe(true));
    expect(ids()).toEqual([first.id]);
    await act(() => result.current.fetchNextPage());
    await waitFor(() => expect(ids()).toEqual([first.id, next.id]));
    await act(() => result.current.fetchNextPage());
    await waitFor(() => expect(ids()).toEqual([first.id, next.id, last.id]));
    expect(result.current.hasNextPage).toBe(false);

    const moved = makeNavigation("moved");
    queryClient.setQueryData(compactSidebarNavigationQueryKey(), moved);
    rerender({ data: moved });
    await waitFor(() => expect(result.current.hasNextPage).toBe(false));
    expect(ids()).toEqual([first.id, next.id, last.id]);
    expect(
      vi
        .mocked(sdk.threads.sidebarPage)
        .mock.calls.map(([args]) => args?.cursor),
    ).toEqual(["start", "start", "last", "moved", "moved-last"]);
    expect(
      vi
        .mocked(sdk.threads.sidebarPage)
        .mock.calls.every(([args]) => args?.limit === 50),
    ).toBe(true);
  } finally {
    unmount();
    queryClient.clear();
  }
});

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function createCoordinatedSidebarHarness(options?: {
  order?: "bootstrap-first" | "pages-first";
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const projectId = "proj_personal";
  const thread = (id: string) => makeThreadListEntry({ id, projectId });
  const makeNavigation = (
    threadIds: string[],
    nextCursor: string | null,
  ): SidebarBootstrapResponse => ({
    ...makeSidebarBootstrapResponse({
      personalProject: makeProjectWithThreadsResponse({
        id: projectId,
        threads: threadIds.map(thread),
      }),
    }),
    page: { nextCursor, hasUnread: false, pendingCount: 0 },
  });
  const initial = makeNavigation(["thr_1"], "c1");
  if (options?.order === "pages-first") {
    queryClient
      .getQueryCache()
      .build(queryClient, { queryKey: compactSidebarPagesQueryKey() });
  }
  queryClient.setQueryData(compactSidebarNavigationQueryKey(), initial);
  const readBootstrap = vi.fn<() => Promise<SidebarBootstrapResponse>>(
    async () => initial,
  );
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result, unmount } = renderHook(
    () => {
      const bootstrap = useQuery({
        queryKey: compactSidebarNavigationQueryKey(),
        queryFn: () => readBootstrap(),
        staleTime: Infinity,
      });
      return useCompactSidebarPages(bootstrap.data);
    },
    { wrapper },
  );
  const sidebarPage = vi.mocked(sdk.threads.sidebarPage);
  const ids = () =>
    result.current.data?.personalProject.threads.map(({ id }) => id);
  const calledCursors = () =>
    sidebarPage.mock.calls.map(([args]) => args?.cursor);
  const expandPages = async (
    pages: readonly { threadIds: string[]; nextCursor: string | null }[],
  ) => {
    for (const page of pages) {
      sidebarPage.mockResolvedValueOnce({
        threads: page.threadIds.map(thread),
        nextCursor: page.nextCursor,
      });
      await act(() => result.current.fetchNextPage());
    }
  };
  const cleanup = () => {
    unmount();
    queryClient.clear();
  };
  return {
    calledCursors,
    cleanup,
    expandPages,
    ids,
    makeNavigation,
    queryClient,
    readBootstrap,
    result,
    sidebarPage,
    thread,
  };
}

it.each(["bootstrap-first", "pages-first"] as const)(
  "awaits an in-flight compact bootstrap once before refetching expanded pages (%s)",
  async (order) => {
    const h = createCoordinatedSidebarHarness({ order });
    try {
      expect(
        h.queryClient
          .getQueryCache()
          .findAll({ queryKey: sidebarNavigationQueryKey() })
          .map((query) => query.queryKey),
      ).toEqual(
        order === "pages-first"
          ? [compactSidebarPagesQueryKey(), compactSidebarNavigationQueryKey()]
          : [compactSidebarNavigationQueryKey(), compactSidebarPagesQueryKey()],
      );

      await h.expandPages([
        { threadIds: ["thr_2"], nextCursor: "c2" },
        { threadIds: ["thr_3"], nextCursor: "c3" },
        { threadIds: ["thr_4"], nextCursor: "c4" },
      ]);
      await waitFor(() =>
        expect(h.ids()).toEqual(["thr_1", "thr_2", "thr_3", "thr_4"]),
      );
      expect(h.result.current.hasNextPage).toBe(true);

      h.sidebarPage.mockClear();
      const nextBootstrap = createDeferredPromise<SidebarBootstrapResponse>();
      h.readBootstrap.mockReturnValueOnce(nextBootstrap.promise);
      h.sidebarPage
        .mockResolvedValueOnce({
          threads: [h.thread("thr_1")],
          nextCursor: "m2",
        })
        .mockResolvedValueOnce({
          threads: [h.thread("thr_2")],
          nextCursor: "m3",
        })
        .mockResolvedValueOnce({
          threads: [h.thread("thr_3")],
          nextCursor: "m4",
        });

      void h.queryClient.refetchQueries(
        { queryKey: sidebarNavigationQueryKey(), type: "active" },
        { cancelRefetch: false },
      );
      await flushMicrotasks();
      expect(h.readBootstrap).toHaveBeenCalledTimes(1);
      expect(h.sidebarPage).not.toHaveBeenCalled();

      nextBootstrap.resolve(h.makeNavigation(["thr_0"], "m1"));
      await waitFor(() =>
        expect(h.ids()).toEqual(["thr_0", "thr_1", "thr_2", "thr_3"]),
      );
      await waitFor(() =>
        expect(h.result.current.isFetchingNextPage).toBe(false),
      );
      expect(h.calledCursors()).toEqual(["m1", "m2", "m3"]);
      expect(h.result.current.hasNextPage).toBe(true);
    } finally {
      h.cleanup();
    }
  },
);

it("refreshes expanded pages once when the compact bootstrap cursor is unchanged", async () => {
  const h = createCoordinatedSidebarHarness();
  try {
    await h.expandPages([
      { threadIds: ["thr_2"], nextCursor: "c2" },
      { threadIds: ["thr_3"], nextCursor: null },
    ]);
    await waitFor(() => expect(h.ids()).toEqual(["thr_1", "thr_2", "thr_3"]));

    h.sidebarPage.mockClear();
    const nextBootstrap = createDeferredPromise<SidebarBootstrapResponse>();
    h.readBootstrap.mockReturnValueOnce(nextBootstrap.promise);
    h.sidebarPage
      .mockResolvedValueOnce({
        threads: [h.thread("thr_2b")],
        nextCursor: "c2",
      })
      .mockResolvedValueOnce({
        threads: [h.thread("thr_3b")],
        nextCursor: null,
      });

    void h.queryClient.refetchQueries(
      { queryKey: sidebarNavigationQueryKey(), type: "active" },
      { cancelRefetch: false },
    );
    await flushMicrotasks();
    expect(h.sidebarPage).not.toHaveBeenCalled();

    nextBootstrap.resolve(h.makeNavigation(["thr_1"], "c1"));
    await waitFor(() => expect(h.ids()).toEqual(["thr_1", "thr_2b", "thr_3b"]));
    await waitFor(() =>
      expect(h.result.current.isFetchingNextPage).toBe(false),
    );
    expect(h.calledCursors()).toEqual(["c1", "c2"]);
    expect(h.result.current.hasNextPage).toBe(false);
  } finally {
    h.cleanup();
  }
});

it("stops awaiting an in-flight compact bootstrap when the pages query is cancelled", async () => {
  const h = createCoordinatedSidebarHarness();
  try {
    await h.expandPages([{ threadIds: ["thr_2"], nextCursor: null }]);
    await waitFor(() => expect(h.ids()).toEqual(["thr_1", "thr_2"]));

    h.sidebarPage.mockClear();
    const nextBootstrap = createDeferredPromise<SidebarBootstrapResponse>();
    h.readBootstrap.mockReturnValueOnce(nextBootstrap.promise);

    void h.queryClient.refetchQueries(
      { queryKey: sidebarNavigationQueryKey(), type: "active" },
      { cancelRefetch: false },
    );
    await flushMicrotasks();
    expect(h.sidebarPage).not.toHaveBeenCalled();

    await act(() =>
      h.queryClient.cancelQueries({ queryKey: compactSidebarPagesQueryKey() }),
    );
    nextBootstrap.resolve(h.makeNavigation(["thr_1"], "c1"));
    await flushMicrotasks();
    expect(h.sidebarPage).not.toHaveBeenCalled();
    expect(h.ids()).toEqual(["thr_1", "thr_2"]);
  } finally {
    h.cleanup();
  }
});

it("falls back on compact bootstrap rejection and recovers after page failure", async () => {
  const h = createCoordinatedSidebarHarness();
  try {
    await h.expandPages([
      { threadIds: ["thr_2"], nextCursor: "c2" },
      { threadIds: ["thr_3"], nextCursor: null },
    ]);
    await waitFor(() => expect(h.ids()).toEqual(["thr_1", "thr_2", "thr_3"]));

    h.sidebarPage.mockClear();
    const failedBootstrap = createDeferredPromise<SidebarBootstrapResponse>();
    h.readBootstrap.mockReturnValueOnce(failedBootstrap.promise);
    h.sidebarPage
      .mockResolvedValueOnce({
        threads: [h.thread("thr_2")],
        nextCursor: "c2",
      })
      .mockResolvedValueOnce({
        threads: [h.thread("thr_3")],
        nextCursor: null,
      });

    void h.queryClient.refetchQueries(
      { queryKey: sidebarNavigationQueryKey(), type: "active" },
      { cancelRefetch: false },
    );
    await flushMicrotasks();
    expect(h.sidebarPage).not.toHaveBeenCalled();

    failedBootstrap.reject(new Error("bootstrap offline"));
    await waitFor(() => expect(h.calledCursors()).toEqual(["c1", "c2"]));
    await waitFor(() =>
      expect(h.result.current.isFetchingNextPage).toBe(false),
    );
    expect(h.result.current.isFetchNextPageError).toBe(false);
    expect(h.ids()).toEqual(["thr_1", "thr_2", "thr_3"]);

    h.sidebarPage.mockClear();
    h.readBootstrap.mockResolvedValueOnce(h.makeNavigation(["thr_0"], "m1"));
    h.sidebarPage
      .mockRejectedValueOnce(new Error("page offline"))
      .mockResolvedValueOnce({
        threads: [h.thread("thr_1")],
        nextCursor: "m2",
      })
      .mockResolvedValueOnce({
        threads: [h.thread("thr_2")],
        nextCursor: null,
      });

    void h.queryClient.refetchQueries(
      { queryKey: sidebarNavigationQueryKey(), type: "active" },
      { cancelRefetch: false },
    );
    await waitFor(() =>
      expect(h.result.current.isFetchNextPageError).toBe(true),
    );
    expect(h.calledCursors()).toEqual(["m1"]);

    await act(() => h.result.current.fetchNextPage());
    await waitFor(() =>
      expect(h.result.current.isFetchNextPageError).toBe(false),
    );
    await waitFor(() => expect(h.ids()).toEqual(["thr_0", "thr_1", "thr_2"]));
    expect(h.calledCursors()).toEqual(["m1", "m1", "m2"]);
    expect(h.result.current.hasNextPage).toBe(false);
  } finally {
    h.cleanup();
  }
});

it("preserves a subsequent refresh when another update arrives mid-flight", async () => {
  const h = createCoordinatedSidebarHarness();
  try {
    await h.expandPages([
      { threadIds: ["thr_2"], nextCursor: "c2" },
      { threadIds: ["thr_3"], nextCursor: null },
    ]);
    await waitFor(() => expect(h.ids()).toEqual(["thr_1", "thr_2", "thr_3"]));

    h.sidebarPage.mockClear();
    const firstBootstrap = createDeferredPromise<SidebarBootstrapResponse>();
    const secondBootstrap = createDeferredPromise<SidebarBootstrapResponse>();
    const firstPage = createDeferredPromise<SidebarThreadPageResponse>();
    h.readBootstrap
      .mockReturnValueOnce(firstBootstrap.promise)
      .mockReturnValueOnce(secondBootstrap.promise);
    h.sidebarPage.mockImplementation(async (args) => {
      switch (args?.cursor) {
        case "a1":
          return firstPage.promise;
        case "a2":
          return { threads: [h.thread("thr_2")], nextCursor: null };
        case "b1":
          return { threads: [h.thread("thr_a")], nextCursor: "b2" };
        case "b2":
          return { threads: [h.thread("thr_1")], nextCursor: null };
        default:
          throw new Error(`Unexpected cursor: ${String(args?.cursor)}`);
      }
    });

    void h.queryClient.refetchQueries(
      { queryKey: sidebarNavigationQueryKey(), type: "active" },
      { cancelRefetch: false },
    );
    firstBootstrap.resolve(h.makeNavigation(["thr_a"], "a1"));
    await waitFor(() => expect(h.calledCursors()).toContain("a1"));

    void h.queryClient.refetchQueries(
      { queryKey: sidebarNavigationQueryKey(), type: "active" },
      { cancelRefetch: false },
    );
    secondBootstrap.resolve(h.makeNavigation(["thr_b"], "b1"));
    await waitFor(() => expect(h.ids()?.[0]).toBe("thr_b"));
    expect(h.calledCursors()).not.toContain("b1");

    firstPage.resolve({ threads: [h.thread("thr_1")], nextCursor: "a2" });

    await waitFor(() => expect(h.ids()).toEqual(["thr_b", "thr_a", "thr_1"]));
    await waitFor(() =>
      expect(h.result.current.isFetchingNextPage).toBe(false),
    );
    expect(h.calledCursors()).not.toContain("c1");
    expect(h.calledCursors().slice(-2)).toEqual(["b1", "b2"]);
    expect(h.result.current.hasNextPage).toBe(false);
  } finally {
    h.cleanup();
  }
});

it("follows a replaced in-flight bootstrap and keeps the newer snapshot on late stale resolution", async () => {
  const h = createCoordinatedSidebarHarness();
  try {
    await h.expandPages([
      { threadIds: ["thr_2"], nextCursor: "c2" },
      { threadIds: ["thr_3"], nextCursor: null },
    ]);
    await waitFor(() => expect(h.ids()).toEqual(["thr_1", "thr_2", "thr_3"]));

    h.sidebarPage.mockClear();
    const staleBootstrap = createDeferredPromise<SidebarBootstrapResponse>();
    const latestBootstrap = createDeferredPromise<SidebarBootstrapResponse>();
    h.readBootstrap
      .mockReturnValueOnce(staleBootstrap.promise)
      .mockReturnValueOnce(latestBootstrap.promise);
    h.sidebarPage.mockImplementation(async (args) => {
      switch (args?.cursor) {
        case "b1":
          return { threads: [h.thread("thr_a")], nextCursor: "b2" };
        case "b2":
          return { threads: [h.thread("thr_1")], nextCursor: null };
        default:
          throw new Error(`Unexpected cursor: ${String(args?.cursor)}`);
      }
    });

    void h.queryClient.refetchQueries(
      { queryKey: sidebarNavigationQueryKey(), type: "active" },
      { cancelRefetch: false },
    );
    await flushMicrotasks();
    expect(h.sidebarPage).not.toHaveBeenCalled();

    void h.queryClient.invalidateQueries({
      queryKey: compactSidebarNavigationQueryKey(),
      exact: true,
    });
    await flushMicrotasks();
    expect(h.sidebarPage).not.toHaveBeenCalled();

    latestBootstrap.resolve(h.makeNavigation(["thr_b"], "b1"));

    await waitFor(() => expect(h.ids()).toEqual(["thr_b", "thr_a", "thr_1"]));
    await waitFor(() =>
      expect(h.result.current.isFetchingNextPage).toBe(false),
    );

    staleBootstrap.resolve(h.makeNavigation(["thr_a"], "a1"));
    await flushMicrotasks();

    expect(h.ids()).toEqual(["thr_b", "thr_a", "thr_1"]);
    expect(h.calledCursors()).toEqual(["b1", "b2"]);
    expect(h.result.current.hasNextPage).toBe(false);
  } finally {
    h.cleanup();
  }
});

it("ignores a late superseded page response after a newer refresh settles", async () => {
  const h = createCoordinatedSidebarHarness();
  try {
    await h.expandPages([
      { threadIds: ["thr_2"], nextCursor: "c2" },
      { threadIds: ["thr_3"], nextCursor: null },
    ]);
    await waitFor(() => expect(h.ids()).toEqual(["thr_1", "thr_2", "thr_3"]));

    h.sidebarPage.mockClear();
    const firstBootstrap = createDeferredPromise<SidebarBootstrapResponse>();
    const secondBootstrap = createDeferredPromise<SidebarBootstrapResponse>();
    const stalePage = createDeferredPromise<SidebarThreadPageResponse>();
    h.readBootstrap
      .mockReturnValueOnce(firstBootstrap.promise)
      .mockReturnValueOnce(secondBootstrap.promise);
    h.sidebarPage.mockImplementation(async (args) => {
      switch (args?.cursor) {
        case "a1":
          return stalePage.promise;
        case "b1":
          return { threads: [h.thread("thr_a")], nextCursor: "b2" };
        case "b2":
          return { threads: [h.thread("thr_1")], nextCursor: null };
        default:
          throw new Error(`Unexpected cursor: ${String(args?.cursor)}`);
      }
    });

    void h.queryClient.invalidateQueries({
      queryKey: sidebarNavigationQueryKey(),
    });
    firstBootstrap.resolve(h.makeNavigation(["thr_a"], "a1"));
    await waitFor(() => expect(h.calledCursors()).toEqual(["a1"]));

    void h.queryClient.invalidateQueries({
      queryKey: sidebarNavigationQueryKey(),
    });
    secondBootstrap.resolve(h.makeNavigation(["thr_b"], "b1"));

    await waitFor(() => expect(h.ids()).toEqual(["thr_b", "thr_a", "thr_1"]));
    await waitFor(() =>
      expect(h.result.current.isFetchingNextPage).toBe(false),
    );

    stalePage.resolve({ threads: [h.thread("thr_stale")], nextCursor: "a2" });
    await flushMicrotasks();

    expect(h.ids()).toEqual(["thr_b", "thr_a", "thr_1"]);
    expect(h.calledCursors()).toEqual(["a1", "b1", "b2"]);
    expect(h.result.current.hasNextPage).toBe(false);
  } finally {
    h.cleanup();
  }
});
