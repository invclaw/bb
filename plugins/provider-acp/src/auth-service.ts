import {
  PluginCliError,
  cliCommand,
  defineRpcContract,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import {
  experimental_acpAgentAuthInspectResultSchema,
  experimental_acpAgentAuthStatusSchema,
} from "@get-bb/plugin-sdk/provider-bridge/acp";
import { z } from "zod";
import type { AcpAgentDefinition } from "./agents.js";
import { acpHostContract } from "./contract.js";

const CLI_AUTH_POLL_INTERVAL_MS = 1_500;
const CLI_AUTH_MAX_WAIT_MS = 5 * 60 * 1000;
const OWNED_AUTH_SESSION_TTL_MS = 10 * 60 * 1000;

export const acpAuthRpcContract = defineRpcContract({
  inspectProviderAuth: {
    input: z
      .object({
        providerId: z.string().min(1),
        hostId: z.string().min(1).optional(),
      })
      .strict(),
    output: experimental_acpAgentAuthInspectResultSchema,
  },
  startProviderAuth: {
    input: z
      .object({
        providerId: z.string().min(1),
        methodId: z.string().min(1),
        hostId: z.string().min(1).optional(),
        suppressBrowserOpen: z.boolean().optional(),
      })
      .strict(),
    output: experimental_acpAgentAuthStatusSchema,
  },
  pollProviderAuth: {
    input: z.object({ authSessionId: z.string().min(1) }).strict(),
    output: experimental_acpAgentAuthStatusSchema,
  },
  cancelProviderAuth: {
    input: z.object({ authSessionId: z.string().min(1) }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
});

function createAcpHostClientType(bb: BbPluginApi) {
  return bb.hosts.experimental_client({ contract: acpHostContract });
}

type AcpHostClient = ReturnType<typeof createAcpHostClientType>;

interface AcpAuthServiceDeps {
  bb: Pick<BbPluginApi, "rpc" | "sdk">;
  host: AcpHostClient;
  getAgent(providerId: string): Promise<AcpAgentDefinition | undefined>;
  pollIntervalMs?: number;
  maxWaitMs?: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function registerAcpAuthService(deps: AcpAuthServiceDeps) {
  const { bb, host, getAgent } = deps;
  const pollIntervalMs = deps.pollIntervalMs ?? CLI_AUTH_POLL_INTERVAL_MS;
  const maxWaitMs = deps.maxWaitMs ?? CLI_AUTH_MAX_WAIT_MS;

  const ownedAuthSessions = new Map<
    string,
    { hostId: string; createdAt: number }
  >();

  function sweepOwnedAuthSessions(): void {
    const cutoff = Date.now() - OWNED_AUTH_SESSION_TTL_MS;
    for (const [id, owned] of ownedAuthSessions) {
      if (owned.createdAt < cutoff) ownedAuthSessions.delete(id);
    }
  }

  function requireOwnedAuthSession(authSessionId: string): { hostId: string } {
    sweepOwnedAuthSessions();
    const owned = ownedAuthSessions.get(authSessionId);
    if (owned === undefined) {
      throw new Error("Sign-in session was not found or expired.");
    }
    return owned;
  }

  async function resolveHostId(requested?: string): Promise<string> {
    const hosts = await bb.sdk.hosts.list({ type: "persistent" });
    if (requested !== undefined) {
      const matched = hosts.find(
        (candidate) =>
          candidate.id === requested || candidate.name === requested,
      );
      if (matched !== undefined) return matched.id;
      return requested;
    }
    const connected = hosts.filter(
      (candidate) => candidate.status === "connected",
    );
    if (connected.length === 1 && connected[0] !== undefined) {
      return connected[0].id;
    }
    if (connected.length === 0) {
      throw new Error("No connected execution machine is available.");
    }
    const names = connected.map((candidate) => candidate.name).join(", ");
    throw new Error(
      `Several execution machines are connected (${names}). Choose one explicitly: pass the machine's hostId, or bb acp login --machine <id-or-name>.`,
    );
  }

  async function requireAgent(providerId: string): Promise<AcpAgentDefinition> {
    const agent =
      (await getAgent(providerId)) ??
      (providerId.startsWith("acp-")
        ? undefined
        : await getAgent(`acp-${providerId}`));
    if (agent === undefined) {
      throw new Error(`ACP provider "${providerId}" is not configured.`);
    }
    return agent;
  }

  async function inspectProviderAuth(input: {
    providerId: string;
    hostId?: string;
  }) {
    const agent = await requireAgent(input.providerId);
    const hostId = await resolveHostId(input.hostId);
    return host.call(
      "inspectAgentAuth",
      {
        command: agent.launch.command,
        args: agent.launch.args,
        env: agent.launch.env,
        ...(agent.launch.cwd ? { cwd: agent.launch.cwd } : {}),
        ...(agent.dialect ? { dialectId: agent.dialect } : {}),
      },
      { hostId },
    );
  }

  async function startProviderAuth(input: {
    providerId: string;
    methodId: string;
    hostId?: string;
    suppressBrowserOpen?: boolean;
  }) {
    const agent = await requireAgent(input.providerId);
    const hostId = await resolveHostId(input.hostId);
    const result = await host.call(
      "startAgentAuth",
      {
        command: agent.launch.command,
        args: agent.launch.args,
        env: agent.launch.env,
        ...(agent.launch.cwd ? { cwd: agent.launch.cwd } : {}),
        methodId: input.methodId,
        ...(agent.dialect ? { dialectId: agent.dialect } : {}),
        ...(input.suppressBrowserOpen === undefined
          ? {}
          : { suppressBrowserOpen: input.suppressBrowserOpen }),
      },
      { hostId },
    );
    sweepOwnedAuthSessions();
    if (result.status === "pending") {
      ownedAuthSessions.set(result.authSessionId, {
        hostId,
        createdAt: Date.now(),
      });
    }
    return result;
  }

  async function pollProviderAuth(input: { authSessionId: string }) {
    const owned = requireOwnedAuthSession(input.authSessionId);
    return host.call(
      "pollAgentAuth",
      { authSessionId: input.authSessionId },
      { hostId: owned.hostId },
    );
  }

  async function cancelProviderAuth(input: { authSessionId: string }) {
    const owned = requireOwnedAuthSession(input.authSessionId);
    ownedAuthSessions.delete(input.authSessionId);
    return host.call(
      "cancelAgentAuth",
      { authSessionId: input.authSessionId },
      { hostId: owned.hostId },
    );
  }

  bb.rpc.register(acpAuthRpcContract, {
    inspectProviderAuth,
    startProviderAuth,
    pollProviderAuth,
    cancelProviderAuth,
  });

  const loginCommand = cliCommand({
    summary: "Sign in to an ACP provider using its ACP authenticate flow",
    positionals: [
      {
        name: "provider-id",
        description: "The ACP provider id (for example acp-workbuddy)",
        required: true,
      },
    ],
    options: {
      method: {
        type: "string",
        description: "Authentication method id (for example iOA)",
      },
      machine: {
        type: "string",
        description: "Execution machine id or name",
      },
      "no-wait": {
        type: "boolean",
        description:
          "Start sign-in and print the sign-in URL and session id without waiting",
      },
      session: {
        type: "string",
        description: "Wait for an existing sign-in session id to finish",
      },
      json: {
        type: "boolean",
        description: "Emit machine-readable JSON",
      },
    },
    async run(input) {
      const providerId = input.positionals["provider-id"];
      const existingSessionId = input.options.session;
      let current;
      if (existingSessionId !== undefined) {
        current = await pollProviderAuth({ authSessionId: existingSessionId });
      } else {
        const hostId = await resolveHostId(input.options.machine);
        const inspected = await inspectProviderAuth({ providerId, hostId });
        if (!inspected.reachable) {
          throw new PluginCliError(
            inspected.error ?? `Could not reach ${providerId}.`,
            { code: "acp_auth_unreachable" },
          );
        }
        if (inspected.methods.length === 0) {
          throw new PluginCliError(
            `${providerId} does not advertise any ACP sign-in methods.`,
            { code: "acp_auth_unsupported" },
          );
        }
        const chosenMethodId =
          input.options.method ??
          (inspected.methods.length === 1
            ? inspected.methods[0]?.id
            : undefined);
        if (chosenMethodId === undefined) {
          const listed = inspected.methods
            .map((method) => `  ${method.id}  ${method.name}`)
            .join("\n");
          if (input.options.json) {
            return {
              exitCode: 0,
              stdout: JSON.stringify(inspected),
            };
          }
          return {
            exitCode: 0,
            stdout: `Available sign-in methods for ${providerId}:\n${listed}\nRun \`bb acp login ${providerId} --method <id>\` to sign in.`,
          };
        }
        current = await startProviderAuth({
          providerId,
          methodId: chosenMethodId,
          hostId,
          ...(input.options["no-wait"] ? { suppressBrowserOpen: true } : {}),
        });
        if (input.options["no-wait"]) {
          if (input.options.json) {
            return {
              exitCode: 0,
              stdout: JSON.stringify(current),
            };
          }
          if (current.status === "succeeded") {
            return {
              exitCode: 0,
              stdout: current.accountLabel
                ? `Signed in to ${providerId} as ${current.accountLabel}.`
                : `Signed in to ${providerId}.`,
            };
          }
          if (current.status === "failed") {
            throw new PluginCliError(current.error ?? "Sign-in failed.", {
              code: "acp_auth_failed",
            });
          }
          const lines = [
            ...(current.authUrl ? [`Sign-in URL: ${current.authUrl}`] : []),
            `Session id: ${current.authSessionId}`,
            `Run \`bb acp login ${providerId} --session ${current.authSessionId}\` to wait for completion.`,
          ];
          return {
            exitCode: 0,
            stdout: lines.join("\n"),
          };
        }
      }
      const deadline = Date.now() + maxWaitMs;
      while (current.status === "pending" && Date.now() < deadline) {
        await delay(pollIntervalMs);
        current = await pollProviderAuth({
          authSessionId: current.authSessionId,
        });
      }
      if (current.status === "pending") {
        const pendingUrl = current.authUrl;
        await cancelProviderAuth({
          authSessionId: current.authSessionId,
        });
        throw new PluginCliError(
          pendingUrl
            ? `Sign-in timed out before completing. Sign-in URL: ${pendingUrl}`
            : "Sign-in timed out before completing.",
          {
            code: "acp_auth_timeout",
          },
        );
      }
      if (current.status === "failed") {
        throw new PluginCliError(current.error ?? "Sign-in failed.", {
          code: "acp_auth_failed",
        });
      }
      return {
        exitCode: 0,
        stdout: input.options.json
          ? JSON.stringify(current)
          : current.accountLabel
            ? `Signed in to ${providerId} as ${current.accountLabel}.`
            : `Signed in to ${providerId}.`,
      };
    },
  });

  return { loginCommand };
}
