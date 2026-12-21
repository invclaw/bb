import { describe, expect, it, vi } from "vitest";
import { PluginCliError } from "@get-bb/plugin-sdk";
import type { AcpAgentDefinition } from "./agents.js";
import { registerAcpAuthService } from "./auth-service.js";

const WORKBUDDY_AGENT: AcpAgentDefinition = {
  id: "acp-workbuddy",
  displayName: "WorkBuddy",
  dialect: "codebuddy",
  launch: {
    displayName: "WorkBuddy",
    command: "node",
    args: ["workbuddy.mjs", "--serve", "--acp", "--acp-transport", "stdio"],
    env: {},
  },
};

function createHarness(options?: {
  hosts?: Array<{ id: string; name: string; status: string }>;
  pollIntervalMs?: number;
  maxWaitMs?: number;
}) {
  const registeredRpc: Record<string, (input: never) => Promise<unknown>> = {};
  const hostCalls: Array<{
    method: string;
    input: unknown;
    hostId: string | undefined;
  }> = [];
  const hostHandlers: Record<
    string,
    (input: unknown, hostId: string | undefined) => Promise<unknown>
  > = {};

  const hosts = options?.hosts ?? [
    { id: "host_1", name: "mac-local", status: "connected" },
  ];

  const { loginCommand } = registerAcpAuthService({
    bb: {
      rpc: {
        register: (_contract: unknown, handlers: Record<string, unknown>) => {
          Object.assign(registeredRpc, handlers);
        },
      } as never,
      sdk: {
        hosts: {
          list: vi.fn(async () => hosts),
        },
      } as never,
    },
    host: {
      call: vi.fn(
        async (
          method: string,
          input: unknown,
          callOptions?: { hostId?: string },
        ) => {
          hostCalls.push({ method, input, hostId: callOptions?.hostId });
          const handler = hostHandlers[method];
          if (!handler) {
            throw new Error(`Unhandled host call: ${method}`);
          }
          return handler(input, callOptions?.hostId);
        },
      ),
    } as never,
    getAgent: async (providerId) =>
      providerId === WORKBUDDY_AGENT.id ? WORKBUDDY_AGENT : undefined,
    ...(options?.pollIntervalMs === undefined
      ? {}
      : { pollIntervalMs: options.pollIntervalMs }),
    ...(options?.maxWaitMs === undefined
      ? {}
      : { maxWaitMs: options.maxWaitMs }),
  });

  return { registeredRpc, hostCalls, hostHandlers, loginCommand };
}

describe("registerAcpAuthService", () => {
  it("binds poll and cancel to the host that started the auth session", async () => {
    const { registeredRpc, hostCalls, hostHandlers } = createHarness({
      hosts: [
        { id: "host_a", name: "linux-a", status: "connected" },
        { id: "host_b", name: "linux-b", status: "connected" },
      ],
    });
    hostHandlers.startAgentAuth = async () => ({
      authSessionId: "sess_1",
      status: "pending",
      authUrl: "https://auth.example.com/1",
      accountLabel: null,
      error: null,
    });
    hostHandlers.pollAgentAuth = async () => ({
      authSessionId: "sess_1",
      status: "pending",
      authUrl: "https://auth.example.com/1",
      accountLabel: null,
      error: null,
    });
    hostHandlers.cancelAgentAuth = async () => ({ ok: true });

    await registeredRpc.startProviderAuth?.({
      providerId: "acp-workbuddy",
      methodId: "iOA",
      hostId: "host_b",
    } as never);
    await registeredRpc.pollProviderAuth?.({
      authSessionId: "sess_1",
    } as never);
    await registeredRpc.cancelProviderAuth?.({
      authSessionId: "sess_1",
    } as never);

    expect(hostCalls.map((call) => [call.method, call.hostId])).toEqual([
      ["startAgentAuth", "host_b"],
      ["pollAgentAuth", "host_b"],
      ["cancelAgentAuth", "host_b"],
    ]);

    await expect(
      registeredRpc.pollProviderAuth?.({ authSessionId: "sess_1" } as never),
    ).rejects.toThrow("Sign-in session was not found or expired.");
    await expect(
      registeredRpc.pollProviderAuth?.({ authSessionId: "unknown" } as never),
    ).rejects.toThrow("Sign-in session was not found or expired.");
  });

  it("refuses to guess a default machine when zero or multiple hosts are connected", async () => {
    const empty = createHarness({ hosts: [] });
    await expect(
      empty.registeredRpc.inspectProviderAuth?.({
        providerId: "acp-workbuddy",
      } as never),
    ).rejects.toThrow("No connected execution machine is available.");

    const multi = createHarness({
      hosts: [
        { id: "host_a", name: "linux-a", status: "connected" },
        { id: "host_b", name: "linux-b", status: "connected" },
      ],
    });
    await expect(
      multi.registeredRpc.inspectProviderAuth?.({
        providerId: "acp-workbuddy",
      } as never),
    ).rejects.toThrow(
      /Several execution machines are connected \(linux-a, linux-b\)/,
    );

    multi.hostHandlers.inspectAgentAuth = async () => ({
      reachable: true,
      authenticated: false,
      accountLabel: null,
      methods: [{ id: "iOA", name: "Login with iOA", description: null }],
      error: null,
    });
    await multi.registeredRpc.inspectProviderAuth?.({
      providerId: "acp-workbuddy",
      hostId: "linux-b",
    } as never);
    expect(multi.hostCalls.at(-1)?.hostId).toBe("host_b");
  });

  it("prints sign-in URL and session id with --no-wait and polls to completion with --session", async () => {
    const { hostCalls, hostHandlers, loginCommand } = createHarness({
      pollIntervalMs: 1,
      maxWaitMs: 200,
    });
    hostHandlers.inspectAgentAuth = async () => ({
      reachable: true,
      authenticated: false,
      accountLabel: null,
      methods: [
        { id: "iOA", name: "Login with iOA", description: null },
        { id: "internal", name: "Login with WeChat", description: null },
      ],
      error: null,
    });
    hostHandlers.startAgentAuth = async () => ({
      authSessionId: "sess_headless",
      status: "pending",
      authUrl: "https://auth.example.com/headless",
      accountLabel: null,
      error: null,
    });
    hostHandlers.pollAgentAuth = async () => ({
      authSessionId: "sess_headless",
      status: "succeeded",
      authUrl: "https://auth.example.com/headless",
      accountLabel: "alice",
      error: null,
    });

    const startResult = await loginCommand.run(
      {
        positionals: { "provider-id": "acp-workbuddy" },
        options: { method: "iOA", "no-wait": true },
      } as never,
      {} as never,
    );
    expect(startResult.exitCode).toBe(0);
    expect(startResult.stdout).toContain(
      "Sign-in URL: https://auth.example.com/headless",
    );
    expect(startResult.stdout).toContain("Session id: sess_headless");
    expect(hostCalls.find((c) => c.method === "startAgentAuth")?.input).toEqual(
      expect.objectContaining({ suppressBrowserOpen: true }),
    );

    const waitResult = await loginCommand.run(
      {
        positionals: { "provider-id": "acp-workbuddy" },
        options: { session: "sess_headless" },
      } as never,
      {} as never,
    );
    expect(waitResult.exitCode).toBe(0);
    expect(waitResult.stdout).toBe("Signed in to acp-workbuddy as alice.");
  });

  it("cancels and includes authUrl when CLI login times out", async () => {
    const { hostCalls, hostHandlers, loginCommand } = createHarness({
      pollIntervalMs: 1,
      maxWaitMs: 5,
    });
    hostHandlers.inspectAgentAuth = async () => ({
      reachable: true,
      authenticated: false,
      accountLabel: null,
      methods: [{ id: "iOA", name: "Login with iOA", description: null }],
      error: null,
    });
    hostHandlers.startAgentAuth = async () => ({
      authSessionId: "sess_timeout",
      status: "pending",
      authUrl: "https://auth.example.com/timeout",
      accountLabel: null,
      error: null,
    });
    hostHandlers.pollAgentAuth = async () => ({
      authSessionId: "sess_timeout",
      status: "pending",
      authUrl: "https://auth.example.com/timeout",
      accountLabel: null,
      error: null,
    });
    hostHandlers.cancelAgentAuth = async () => ({ ok: true });

    await expect(
      loginCommand.run(
        {
          positionals: { "provider-id": "acp-workbuddy" },
          options: { method: "iOA" },
        } as never,
        {} as never,
      ),
    ).rejects.toThrow(
      new PluginCliError(
        "Sign-in timed out before completing. Sign-in URL: https://auth.example.com/timeout",
        { code: "acp_auth_timeout" },
      ),
    );
    expect(hostCalls.some((c) => c.method === "cancelAgentAuth")).toBe(true);
  });
});
