import { z } from "zod";

export const ACP_AUTH_RPC_METHODS = {
  inspect: "inspectProviderAuth",
  start: "startProviderAuth",
  poll: "pollProviderAuth",
  cancel: "cancelProviderAuth",
} as const;

export const acpAuthMethodInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable(),
});
export type AcpAuthMethodInfo = z.infer<typeof acpAuthMethodInfoSchema>;

export const acpAgentAuthInspectResultSchema = z.object({
  reachable: z.boolean(),
  authenticated: z.boolean().nullable(),
  accountLabel: z.string().nullable(),
  methods: z.array(acpAuthMethodInfoSchema),
  error: z.string().nullable(),
});
export type AcpAgentAuthInspectResult = z.infer<
  typeof acpAgentAuthInspectResultSchema
>;

export const acpAgentAuthStatusSchema = z.object({
  authSessionId: z.string().min(1),
  status: z.enum(["pending", "succeeded", "failed"]),
  authUrl: z.string().nullable(),
  accountLabel: z.string().nullable(),
  error: z.string().nullable(),
});
export type AcpAgentAuthStatus = z.infer<typeof acpAgentAuthStatusSchema>;
