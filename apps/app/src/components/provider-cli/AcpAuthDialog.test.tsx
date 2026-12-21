// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpAuthDialog } from "./AcpAuthDialog";

const { callPluginRpcMock, openUrlInExternalBrowserMock, recheckMock } =
  vi.hoisted(() => ({
    callPluginRpcMock: vi.fn(),
    openUrlInExternalBrowserMock: vi.fn(),
    recheckMock: vi.fn(async () => undefined),
  }));

vi.mock("@/lib/plugin-sdk-hooks", () => ({
  callPluginRpc: callPluginRpcMock,
}));

vi.mock("@/lib/url-open-routing", () => ({
  openUrlInExternalBrowser: openUrlInExternalBrowserMock,
}));

vi.mock("@/hooks/queries/host-provider-state-queries", () => ({
  recheckHostProviderStates: recheckMock,
}));

vi.mock("@/hooks/cache-owners/system-cache-effects", () => ({
  invalidateSystemExecutionOptions: vi.fn(async () => undefined),
  invalidateSystemProviders: vi.fn(async () => undefined),
  restartSystemProviderStatesLoad: vi.fn(async () => undefined),
  retryAuthRequiredExecutionOptions: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    message: vi.fn(),
  },
}));

function renderDialog(props?: Partial<Parameters<typeof AcpAuthDialog>[0]>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onOpenChange = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <AcpAuthDialog
        open
        onOpenChange={onOpenChange}
        pluginId="custom-acp-plugin"
        providerId="acp-workbuddy"
        displayName="WorkBuddy"
        hostId="host_1"
        {...props}
      />
    </QueryClientProvider>,
  );
  return { onOpenChange };
}

describe("AcpAuthDialog", () => {
  const originalOpen = window.open;
  const originalFocus = window.focus;
  let focusSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    callPluginRpcMock.mockReset();
    openUrlInExternalBrowserMock.mockReset();
    recheckMock.mockReset();
    recheckMock.mockResolvedValue(undefined);
    focusSpy = vi.fn();
    window.focus = focusSpy as unknown as typeof window.focus;
  });

  afterEach(() => {
    window.open = originalOpen;
    window.focus = originalFocus;
  });

  it("routes RPCs to the provider's pluginId and focuses window only when closing an open pop-up", async () => {
    const popupClose = vi.fn();
    const popupReplace = vi.fn();
    const popupFocus = vi.fn();
    const fakePopup = {
      closed: false,
      close: popupClose,
      focus: popupFocus,
      location: { replace: popupReplace },
      document: {
        title: "",
        body: { style: {}, textContent: "" },
      },
    };
    window.open = vi.fn(() => fakePopup as unknown as Window);

    callPluginRpcMock.mockImplementation(
      async (_fetch: unknown, pluginId: string, method: string) => {
        expect(pluginId).toBe("custom-acp-plugin");
        if (method === "inspectProviderAuth") {
          return {
            reachable: true,
            authenticated: false,
            accountLabel: null,
            methods: [{ id: "iOA", name: "Login with iOA", description: null }],
            error: null,
          };
        }
        if (method === "startProviderAuth") {
          return {
            authSessionId: "sess_1",
            status: "succeeded",
            authUrl: null,
            accountLabel: "alice",
            error: null,
          };
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    );

    const { onOpenChange } = renderDialog();
    const methodButton = await screen.findByRole("button", {
      name: /Login with iOA/i,
    });
    fireEvent.click(methodButton);

    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    expect(popupClose).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledTimes(1);
  });

  it("does not steal focus when already signed in without opening a pop-up", async () => {
    callPluginRpcMock.mockResolvedValue({
      reachable: true,
      authenticated: true,
      accountLabel: "alice",
      methods: [],
      error: null,
    });

    const { onOpenChange } = renderDialog();
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    expect(focusSpy).not.toHaveBeenCalled();
  });

  it("falls back to external browser when window.open is blocked and does not steal focus", async () => {
    window.open = vi.fn(() => null);
    callPluginRpcMock.mockImplementation(
      async (_fetch: unknown, _pluginId: string, method: string) => {
        if (method === "inspectProviderAuth") {
          return {
            reachable: true,
            authenticated: false,
            accountLabel: null,
            methods: [{ id: "iOA", name: "Login with iOA", description: null }],
            error: null,
          };
        }
        if (method === "startProviderAuth") {
          return {
            authSessionId: "sess_ext",
            status: "pending",
            authUrl: "https://auth.example.com/ext",
            accountLabel: null,
            error: null,
          };
        }
        if (method === "pollProviderAuth") {
          return {
            authSessionId: "sess_ext",
            status: "succeeded",
            authUrl: "https://auth.example.com/ext",
            accountLabel: "alice",
            error: null,
          };
        }
        return { ok: true };
      },
    );

    const { onOpenChange } = renderDialog();
    fireEvent.click(
      await screen.findByRole("button", { name: /Login with iOA/i }),
    );

    await waitFor(() => {
      expect(openUrlInExternalBrowserMock).toHaveBeenCalledWith(
        "https://auth.example.com/ext",
      );
    });

    fireEvent.click(screen.getByRole("button", { name: /I've signed in/i }));
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    expect(focusSpy).not.toHaveBeenCalled();
  });
});
