import { defineSplit } from "@/lib/define-split";

export interface ProviderAuthBannerProps {
  providerId: string;
  displayName: string;
  pluginId: string | undefined;
  family?: string | undefined;
  supportsHealth?: boolean | undefined;
  hostId: string | null;
  enabled?: boolean;
}

function EmptyBanner() {
  return null;
}

export const ProviderAuthBanner = defineSplit<ProviderAuthBannerProps>({
  id: "AcpProviderAuthBanner",
  load: () =>
    import("./AcpProviderAuthBanner").then((m) => m.AcpProviderAuthBanner),
  loading: EmptyBanner,
  error: EmptyBanner,
  tier: "intent",
  mountWhen: (props) =>
    (props.enabled ?? true) &&
    props.hostId !== null &&
    props.family === "acp" &&
    props.supportsHealth === true &&
    Boolean(props.pluginId) &&
    props.providerId.length > 0,
  suspends: false,
});
