import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@bb/shared-ui/button";
import {
  recheckHostProviderStates,
  useHostProviderStatesAsTheyLoad,
} from "@/hooks/queries/host-provider-state-queries";
import {
  invalidateSystemExecutionOptions,
  invalidateSystemProviders,
  restartSystemProviderStatesLoad,
  retryAuthRequiredExecutionOptions,
} from "@/hooks/cache-owners/system-cache-effects";
import { AcpAuthDialog } from "@/components/provider-cli/AcpAuthDialog";
import { ProviderRequirementBanner } from "./ProviderRequirementBanner";
import type { ProviderAuthBannerProps } from "./ProviderAuthBanner";

const FOCUS_RECHECK_MIN_INTERVAL_MS = 5_000;

export function AcpProviderAuthBanner({
  providerId,
  displayName,
  pluginId,
  family,
  supportsHealth,
  hostId,
  enabled = true,
}: ProviderAuthBannerProps) {
  const queryClient = useQueryClient();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const lastFocusRecheckRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const shouldCheck =
    enabled &&
    hostId !== null &&
    family === "acp" &&
    supportsHealth === true &&
    Boolean(pluginId) &&
    providerId.length > 0;
  const providerIds = useMemo(
    () => (shouldCheck ? [providerId] : []),
    [providerId, shouldCheck],
  );
  const [check] = useHostProviderStatesAsTheyLoad({
    hostId,
    providerIds,
    enabled: shouldCheck,
  });

  const needsAcpSignIn =
    shouldCheck &&
    check?.kind === "answered" &&
    check.state.status === "unauthenticated" &&
    check.state.loginCommand === null;

  const triggerRecheck = useCallback(() => {
    if (hostId === null || rechecking) return;
    setRechecking(true);
    void Promise.all([
      recheckHostProviderStates({
        queryClient,
        hostId,
        providerIds: [providerId],
      }),
      invalidateSystemProviders({ queryClient }),
      restartSystemProviderStatesLoad({ queryClient, hostId }),
      invalidateSystemExecutionOptions({ queryClient, hostId }),
    ])
      .then(() => {
        retryAuthRequiredExecutionOptions({ queryClient, providerId });
      })
      .finally(() => {
        if (mountedRef.current) setRechecking(false);
      });
  }, [hostId, providerId, queryClient, rechecking]);

  useEffect(() => {
    if (!needsAcpSignIn || dialogOpen || hostId === null) return;
    const handleReturn = () => {
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - lastFocusRecheckRef.current < FOCUS_RECHECK_MIN_INTERVAL_MS) {
        return;
      }
      lastFocusRecheckRef.current = now;
      void recheckHostProviderStates({
        queryClient,
        hostId,
        providerIds: [providerId],
      }).then(() => {
        retryAuthRequiredExecutionOptions({ queryClient, providerId });
      });
    };
    window.addEventListener("focus", handleReturn);
    document.addEventListener("visibilitychange", handleReturn);
    return () => {
      window.removeEventListener("focus", handleReturn);
      document.removeEventListener("visibilitychange", handleReturn);
    };
  }, [dialogOpen, hostId, needsAcpSignIn, providerId, queryClient]);

  if (!needsAcpSignIn || hostId === null || !pluginId) {
    return null;
  }

  return (
    <>
      <ProviderRequirementBanner
        title={`${displayName} not signed in`}
        description={`Sign in to ${displayName} to send messages.`}
        action={
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 px-2.5"
              disabled={rechecking}
              onClick={triggerRecheck}
            >
              {rechecking ? "Checking…" : "Recheck"}
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-8 px-3"
              onClick={() => setDialogOpen(true)}
            >
              Sign in
            </Button>
          </div>
        }
      />
      <AcpAuthDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        pluginId={pluginId}
        providerId={providerId}
        displayName={displayName}
        hostId={hostId}
      />
    </>
  );
}
