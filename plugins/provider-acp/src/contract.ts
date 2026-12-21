import { defineRpcContract } from "@get-bb/plugin-sdk";
import { experimental_nativeRootsHostContract } from "@get-bb/plugin-sdk/host";
import {
  experimental_acpAgentAuthInspectResultSchema,
  experimental_acpAgentAuthStatusSchema,
  experimental_acpAgentProbeSchema,
} from "@get-bb/plugin-sdk/provider-bridge/acp";
import { z } from "zod";

const acpLaunchHostInputSchema = z
  .object({
    cwd: z.string().min(1).optional(),
    command: z.string().min(1),
    args: z.array(z.string()),
    env: z.record(z.string(), z.string()),
  })
  .strict();

export const acpHostContract = defineRpcContract({
  probeAgent: {
    input: acpLaunchHostInputSchema,
    output: experimental_acpAgentProbeSchema,
  },
  inspectAgentAuth: {
    input: acpLaunchHostInputSchema.extend({
      dialectId: z.string().min(1).optional(),
    }),
    output: experimental_acpAgentAuthInspectResultSchema,
  },
  startAgentAuth: {
    input: acpLaunchHostInputSchema.extend({
      methodId: z.string().min(1),
      dialectId: z.string().min(1).optional(),
      suppressBrowserOpen: z.boolean().optional(),
    }),
    output: experimental_acpAgentAuthStatusSchema,
  },
  pollAgentAuth: {
    input: z.object({ authSessionId: z.string().min(1) }).strict(),
    output: experimental_acpAgentAuthStatusSchema,
  },
  cancelAgentAuth: {
    input: z.object({ authSessionId: z.string().min(1) }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  ...experimental_nativeRootsHostContract,
});
