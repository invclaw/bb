import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { experimental_execHostFile } from "@get-bb/plugin-sdk/process";
import {
  experimental_defineHostEntry,
  experimental_fitNativeSessionTranscript,
} from "@get-bb/plugin-sdk/host";
import { antigravityHostContract } from "./src/host-contract.js";
import { agyDiagnosticSchema } from "./src/rpc.js";
import { experimental_defineProviderBridge } from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_steeringAcpProviderBridge } from "@get-bb/plugin-sdk/provider-bridge/acp";
import { withEnhancedMaintenance } from "bb-plugin-provider-acp/enhanced-maintenance";
import { z } from "zod";
import { resolveAntigravityNativeRoots } from "./src/native-roots.js";
import {
  listAntigravitySessions,
  listAntigravitySessionSources,
  readAntigravitySessionTranscript,
} from "./src/native-session-import.js";

const bin = dirname(process.execPath);
const bridge = withEnhancedMaintenance(
  experimental_steeringAcpProviderBridge,
  bin,
);
const options = z.looseObject({
  providerId: z.literal("acp-agy").optional(),
  providerOptions: z
    .looseObject({
      acpLaunchSpec: z.looseObject({ command: z.string() }),
    })
    .optional(),
});
const request = z.looseObject({
  params: options.extend({ options: options.optional() }),
});

export const experimental_providerBridge = experimental_defineProviderBridge({
  ...bridge,
  handleLine(line) {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return bridge.handleLine(line);
    }
    const result = request.safeParse(raw);
    if (!result.success) return bridge.handleLine(line);
    const { params } = result.data;
    const spec = (params.options?.providerOptions ?? params.providerOptions)
      ?.acpLaunchSpec;
    if (spec?.command !== "bb-agy") return bridge.handleLine(line);
    spec.command = join(bin, "bb-agy");
    return bridge.handleLine(JSON.stringify(result.data));
  },
});

export async function diagnoseAgyHost(
  input: {
    action: "status" | "redetect" | "repair";
    env: Record<string, string>;
  },
  context: { signal: AbortSignal },
) {
  const { stdout } = await experimental_execHostFile(
    join(bin, "bb-agy"),
    [input.action],
    {
      env: { ...process.env, ...input.env },
      signal: context.signal,
      timeout: input.action === "repair" ? 60_000 : 30_000,
    },
  );
  return agyDiagnosticSchema.parse(JSON.parse(stdout));
}

function resolveImportEnv(
  providerOptions: Record<string, unknown> | undefined,
): { env: NodeJS.ProcessEnv; homeDir: string } {
  const launchSpec =
    providerOptions !== undefined &&
    typeof providerOptions.acpLaunchSpec === "object" &&
    providerOptions.acpLaunchSpec !== null &&
    !Array.isArray(providerOptions.acpLaunchSpec)
      ? (providerOptions.acpLaunchSpec as Record<string, unknown>)
      : null;
  const specEnv =
    launchSpec !== null &&
    typeof launchSpec.env === "object" &&
    launchSpec.env !== null &&
    !Array.isArray(launchSpec.env)
      ? (launchSpec.env as Record<string, unknown>)
      : null;
  const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
  if (specEnv !== null) {
    for (const [key, value] of Object.entries(specEnv)) {
      if (typeof value === "string" && value.length > 0) {
        mergedEnv[key] = value;
      }
    }
  }
  const homeDir =
    typeof mergedEnv.HOME === "string" && mergedEnv.HOME.length > 0
      ? mergedEnv.HOME
      : homedir();
  return { env: mergedEnv, homeDir };
}

export default experimental_defineHostEntry({
  contract: antigravityHostContract,
  handlers: {
    diagnoseAgy: diagnoseAgyHost,
    resolveNativeRoots: (input) =>
      resolveAntigravityNativeRoots({
        cwd: input.cwd,
        homeDir: homedir(),
      }),
    "nativeSessionImport.sources": (input) => {
      const { env, homeDir } = resolveImportEnv(input.providerOptions);
      return listAntigravitySessionSources({ env, homeDir });
    },
    "nativeSessionImport.list": (input) => {
      if (input.sourceId !== undefined && input.sourceId !== "default") {
        throw new Error(
          `Unknown Antigravity history source "${input.sourceId}"`,
        );
      }
      const { env, homeDir } = resolveImportEnv(input.providerOptions);
      return listAntigravitySessions({
        env,
        homeDir,
        cursor: input.cursor,
      });
    },
    "nativeSessionImport.read": async (input) => {
      if (input.sourceId !== undefined && input.sourceId !== "default") {
        throw new Error(
          `Unknown Antigravity history source "${input.sourceId}"`,
        );
      }
      const { env, homeDir } = resolveImportEnv(input.providerOptions);
      return experimental_fitNativeSessionTranscript(
        await readAntigravitySessionTranscript({
          env,
          homeDir,
          sessionId: input.sessionId,
          cwd: input.cwd,
        }),
      );
    },
  },
});
