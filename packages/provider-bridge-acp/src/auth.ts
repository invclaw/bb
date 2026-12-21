import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  acpAgentAuthInspectResultSchema,
  acpAgentAuthStatusSchema,
  acpAuthMethodInfoSchema,
  type AcpAgentAuthInspectResult,
  type AcpAgentAuthStatus,
  type AcpAuthMethodInfo,
} from "@bb/domain/acp-auth";
import { buildProviderCliEnv } from "@bb/provider-bridge-protocol/bridge-kit";
import {
  AcpAgentExitedError,
  createAcpAgentConnection,
  requestAcpInitialize,
} from "./bridge/agent-connection.js";

const AUTH_INSPECT_TIMEOUT_MS = 12_000;
const AUTH_START_WAIT_MS = 5_000;
const AUTH_SESSION_TIMEOUT_MS = 5 * 60 * 1000;
const AUTH_COMPLETED_TTL_MS = 60_000;

export {
  acpAgentAuthInspectResultSchema,
  acpAgentAuthStatusSchema,
  acpAuthMethodInfoSchema,
};
export type {
  AcpAgentAuthInspectResult,
  AcpAgentAuthStatus,
  AcpAuthMethodInfo,
};

export interface AcpAgentAuthInspectRequest {
  command: string;
  args: readonly string[];
  env?: Record<string, string>;
  cwd: string;
  dialectId?: string;
  timeoutMs?: number;
}

export interface AcpAgentAuthStartRequest {
  command: string;
  args: readonly string[];
  env?: Record<string, string>;
  cwd: string;
  methodId: string;
  dialectId?: string;
  suppressBrowserOpen?: boolean;
}

const codebuddyUserInfoSchema = z
  .object({
    userInfo: z
      .object({
        userId: z.string().optional(),
        userName: z.string().nullish(),
        userNickname: z.string().nullish(),
        enterpriseName: z.string().nullish(),
        accessToken: z.string().nullish(),
        token: z.string().nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const codebuddyAuthenticateResultSchema = z
  .object({
    _meta: z
      .object({
        "codebuddy.ai/userinfo": z
          .object({
            userName: z.string().nullish(),
            userNickname: z.string().nullish(),
            enterpriseName: z.string().nullish(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const authUrlNotificationSchema = z
  .object({
    authUrl: z.string().url(),
  })
  .passthrough();

function describeError(error: unknown): string {
  if (error instanceof AcpAgentExitedError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function formatUserLabel(info: {
  userName?: string | null;
  userNickname?: string | null;
  enterpriseName?: string | null;
}): string | null {
  const candidates = [info.userNickname, info.userName, info.enterpriseName];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function parseCodeBuddyUserInfo(raw: unknown): {
  authenticated: boolean;
  accountLabel: string | null;
} {
  const parsed = codebuddyUserInfoSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.userInfo) {
    return { authenticated: false, accountLabel: null };
  }
  const info = parsed.data.userInfo;
  const hasToken =
    (typeof info.accessToken === "string" &&
      info.accessToken.trim().length > 0) ||
    (typeof info.token === "string" && info.token.trim().length > 0);
  if (!hasToken) {
    return { authenticated: false, accountLabel: null };
  }
  return {
    authenticated: true,
    accountLabel: formatUserLabel(info),
  };
}

function extractAuthUrlFromNotification(
  method: string,
  params: unknown,
): string | null {
  if (method !== "_codebuddy.ai/authUrl" && !method.endsWith("/authUrl")) {
    return null;
  }
  const parsed = authUrlNotificationSchema.safeParse(params);
  return parsed.success ? parsed.data.authUrl : null;
}

function extractAuthenticatedAccountLabel(raw: unknown): string | null {
  const parsed = codebuddyAuthenticateResultSchema.safeParse(raw);
  const info = parsed.success
    ? parsed.data._meta?.["codebuddy.ai/userinfo"]
    : undefined;
  return info ? formatUserLabel(info) : null;
}

export async function readCodeBuddyAccount(args: {
  command: string;
  args?: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
}): Promise<{ email: string | null } | null> {
  const inspected = await inspectAcpAgentAuth({
    command: args.command,
    args: args.args ?? [],
    cwd: args.cwd ?? process.cwd(),
    dialectId: "codebuddy",
    env: Object.fromEntries(
      Object.entries(args.env).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ),
    ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
  });
  if (!inspected.reachable) {
    throw new Error(inspected.error ?? "Could not reach CodeBuddy ACP agent.");
  }
  if (inspected.authenticated !== true) {
    return null;
  }
  return { email: inspected.accountLabel };
}

export async function inspectAcpAgentAuth(
  request: AcpAgentAuthInspectRequest,
): Promise<AcpAgentAuthInspectResult> {
  const timeoutMs = request.timeoutMs ?? AUTH_INSPECT_TIMEOUT_MS;
  let connection: ReturnType<typeof createAcpAgentConnection> | undefined;
  try {
    connection = createAcpAgentConnection({
      command: request.command,
      args: [...request.args],
      cwd: request.cwd,
      env: buildProviderCliEnv(request.env),
      recordThreadId: null,
      onNotification: () => {},
      onRequest: (_method, _params, responder) => {
        responder.error(-32601, "bb is inspecting this agent's auth status");
      },
      onExit: () => {},
    });
  } catch (error) {
    return {
      reachable: false,
      authenticated: null,
      accountLabel: null,
      methods: [],
      error: describeError(error),
    };
  }

  const connected = connection;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `The agent did not answer initialize within ${timeoutMs}ms.`,
          ),
        ),
      timeoutMs,
    );
    timer.unref?.();
  });

  try {
    const capabilities = await Promise.race([
      requestAcpInitialize(connected, { fsAccess: false }),
      timeout,
    ]);
    const methods: AcpAuthMethodInfo[] = capabilities.authMethods.map(
      (method) => ({
        id: method.id,
        name: method.name,
        description: method.description ?? null,
      }),
    );

    let authenticated: boolean | null = null;
    let accountLabel: string | null = null;
    if (request.dialectId === "codebuddy") {
      try {
        const rawUserInfo = await Promise.race([
          connected.request({
            method: "_codebuddy.ai/getUserInfo",
            params: {},
            resultSchema: z.unknown(),
            timeoutMs,
          }),
          timeout,
        ]);
        const status = parseCodeBuddyUserInfo(rawUserInfo);
        authenticated = status.authenticated;
        accountLabel = status.accountLabel;
      } catch {
        authenticated = null;
      }
    }

    return {
      reachable: true,
      authenticated,
      accountLabel,
      methods,
      error: null,
    };
  } catch (error) {
    return {
      reachable: false,
      authenticated: null,
      accountLabel: null,
      methods: [],
      error: describeError(error),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    void connected.kill().catch(() => {});
  }
}

interface ActiveAuthSession {
  id: string;
  launchKey: string;
  dialectId: string | undefined;
  connection: ReturnType<typeof createAcpAgentConnection>;
  status: "pending" | "succeeded" | "failed";
  authUrl: string | null;
  accountLabel: string | null;
  error: string | null;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
  onUpdate: (() => void) | null;
}

const activeAuthSessions = new Map<string, ActiveAuthSession>();

function snapshotOf(session: ActiveAuthSession): AcpAgentAuthStatus {
  return {
    authSessionId: session.id,
    status: session.status,
    authUrl: session.authUrl,
    accountLabel: session.accountLabel,
    error: session.error,
  };
}

function finalizeAuthSession(
  session: ActiveAuthSession,
  patch: {
    status: "succeeded" | "failed";
    accountLabel?: string | null;
    error?: string | null;
  },
): void {
  if (session.status !== "pending") return;
  session.status = patch.status;
  if (patch.accountLabel !== undefined) {
    session.accountLabel = patch.accountLabel;
  }
  if (patch.error !== undefined) {
    session.error = patch.error;
  }
  session.onUpdate?.();
  void session.connection.kill().catch(() => {});
  session.cleanupTimer = setTimeout(() => {
    activeAuthSessions.delete(session.id);
  }, AUTH_COMPLETED_TTL_MS);
  session.cleanupTimer.unref?.();
}

function buildAuthLaunchEnv(request: {
  env?: Record<string, string>;
  dialectId?: string;
  suppressBrowserOpen?: boolean;
}): Record<string, string> | undefined {
  if (
    request.suppressBrowserOpen !== true ||
    request.dialectId !== "codebuddy" ||
    process.platform === "win32" ||
    request.env?.BROWSER
  ) {
    return request.env;
  }
  return {
    ...request.env,
    BROWSER: "true",
  };
}

export async function startAcpAgentAuth(
  request: AcpAgentAuthStartRequest,
): Promise<AcpAgentAuthStatus> {
  const launchKey = JSON.stringify([request.command, request.args]);
  for (const existing of activeAuthSessions.values()) {
    if (existing.launchKey === launchKey && existing.status === "pending") {
      await cancelAcpAgentAuth(existing.id);
    }
  }

  const id = randomUUID();
  let connection: ReturnType<typeof createAcpAgentConnection>;
  try {
    connection = createAcpAgentConnection({
      command: request.command,
      args: [...request.args],
      cwd: request.cwd,
      env: buildProviderCliEnv(buildAuthLaunchEnv(request)),
      recordThreadId: null,
      onNotification: (method, params) => {
        const session = activeAuthSessions.get(id);
        if (!session || session.status !== "pending") return;
        if (session.dialectId !== "codebuddy") return;
        const url = extractAuthUrlFromNotification(method, params);
        if (url !== null) {
          session.authUrl = url;
          session.onUpdate?.();
        }
      },
      onRequest: (_method, _params, responder) => {
        responder.error(-32601, "bb is authenticating this agent");
      },
      onExit: (error) => {
        const session = activeAuthSessions.get(id);
        if (!session || session.status !== "pending") return;
        finalizeAuthSession(session, {
          status: "failed",
          error: describeError(error),
        });
      },
    });
  } catch (error) {
    return {
      authSessionId: id,
      status: "failed",
      authUrl: null,
      accountLabel: null,
      error: describeError(error),
    };
  }

  const session: ActiveAuthSession = {
    id,
    launchKey,
    dialectId: request.dialectId,
    connection,
    status: "pending",
    authUrl: null,
    accountLabel: null,
    error: null,
    cleanupTimer: null,
    onUpdate: null,
  };
  activeAuthSessions.set(id, session);

  void (async () => {
    try {
      await requestAcpInitialize(connection, { fsAccess: false });
      const result = await connection.request({
        method: "authenticate",
        params: { methodId: request.methodId },
        resultSchema: z.unknown(),
        timeoutMs: AUTH_SESSION_TIMEOUT_MS,
      });
      finalizeAuthSession(session, {
        status: "succeeded",
        accountLabel: extractAuthenticatedAccountLabel(result),
        error: null,
      });
    } catch (error) {
      finalizeAuthSession(session, {
        status: "failed",
        error: describeError(error),
      });
    }
  })();

  await new Promise<void>((resolve) => {
    const finish = () => {
      session.onUpdate = null;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, AUTH_START_WAIT_MS);
    timer.unref?.();
    session.onUpdate = () => {
      if (session.status !== "pending" || session.authUrl !== null) {
        finish();
      }
    };
    if (session.status !== "pending" || session.authUrl !== null) {
      finish();
    }
  });

  return snapshotOf(session);
}

export function pollAcpAgentAuth(authSessionId: string): AcpAgentAuthStatus {
  const session = activeAuthSessions.get(authSessionId);
  if (!session) {
    return {
      authSessionId,
      status: "failed",
      authUrl: null,
      accountLabel: null,
      error: "Sign-in session was not found or expired.",
    };
  }
  return snapshotOf(session);
}

export async function cancelAcpAgentAuth(authSessionId: string): Promise<void> {
  const session = activeAuthSessions.get(authSessionId);
  if (!session) return;
  if (session.cleanupTimer !== null) {
    clearTimeout(session.cleanupTimer);
    session.cleanupTimer = null;
  }
  activeAuthSessions.delete(authSessionId);
  session.status = "failed";
  session.error = "Cancelled";
  session.onUpdate?.();
  await session.connection.kill().catch(() => {});
}

export const __authTesting = {
  buildAuthLaunchEnv,
  parseCodeBuddyUserInfo,
  extractAuthUrlFromNotification,
  extractAuthenticatedAccountLabel,
};
