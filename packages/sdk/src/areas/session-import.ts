import type {
  SessionImportCommitRequest,
  SessionImportCommitResponse,
  SessionImportProvidersRequest,
  SessionImportProvidersResponse,
  SessionImportSessionsRequest,
  SessionImportSessionsResponse,
} from "@bb/server-contract";
import { signalRequestArgs, type CreateSdkAreaArgs } from "./common.js";

export type ExperimentalSessionImportProvidersArgs =
  SessionImportProvidersRequest & {
    signal?: AbortSignal;
  };

export type ExperimentalSessionImportProvidersResult =
  SessionImportProvidersResponse;

export type ExperimentalSessionImportSessionsArgs =
  SessionImportSessionsRequest & {
    signal?: AbortSignal;
  };

export type ExperimentalSessionImportSessionsResult =
  SessionImportSessionsResponse;

export type ExperimentalSessionImportCommitArgs = SessionImportCommitRequest & {
  signal?: AbortSignal;
};

export type ExperimentalSessionImportCommitResult = SessionImportCommitResponse;

export interface ExperimentalSessionImportArea {
  providers(
    args?: ExperimentalSessionImportProvidersArgs,
  ): Promise<ExperimentalSessionImportProvidersResult>;
  sessions(
    args: ExperimentalSessionImportSessionsArgs,
  ): Promise<ExperimentalSessionImportSessionsResult>;
  commit(
    args: ExperimentalSessionImportCommitArgs,
  ): Promise<ExperimentalSessionImportCommitResult>;
}

export function createSessionImportArea({
  transport,
}: CreateSdkAreaArgs): ExperimentalSessionImportArea {
  return {
    async providers(input = {}) {
      const { signal, ...body } = input;
      return transport.readJson(
        transport.api.v1["session-import"].providers.$post(
          { json: body },
          ...signalRequestArgs(signal),
        ),
      );
    },
    async sessions(input) {
      const { signal, ...body } = input;
      return transport.readJson(
        transport.api.v1["session-import"].sessions.$post(
          { json: body },
          ...signalRequestArgs(signal),
        ),
      );
    },
    async commit(input) {
      const { signal, ...body } = input;
      return transport.readJson(
        transport.api.v1["session-import"].import.$post(
          { json: body },
          ...signalRequestArgs(signal),
        ),
      );
    },
  };
}
