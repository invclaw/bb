import { Button } from "./button";
import { createSharedTranslator } from "../../lib/document-locale";
import { ActivityMotion } from "./activity-motion";
import { Icon } from "./icon";

const threadUnarchiveI18n = createSharedTranslator(
  "shared-ui-thread-unarchive-button",
  {
    en: {
      ariaLabel: "Unarchive thread",
      restoring: "Restoring…",
      unarchive: "Unarchive",
    },
    "zh-CN": {
      ariaLabel: "取消归档会话",
      restoring: "正在恢复…",
      unarchive: "取消归档",
    },
    "zh-TW": {
      ariaLabel: "取消封存對話",
      restoring: "正在復原…",
      unarchive: "取消封存",
    },
  },
);

export function ThreadUnarchiveButton({
  isPending,
  onUnarchive,
  variant = "icon",
}: {
  isPending?: boolean;
  onUnarchive: () => void;
  variant?: "icon" | "secondary";
}) {
  const { t } = threadUnarchiveI18n.useTranslate();
  const isSecondary = variant === "secondary";
  return (
    <Button
      type="button"
      variant={isSecondary ? "secondary" : "ghost"}
      size={isSecondary ? undefined : "icon"}
      aria-label={t("ariaLabel")}
      onClick={onUnarchive}
      disabled={Boolean(isPending)}
      className={
        isSecondary ? "h-7 shrink-0 px-2.5 text-xs font-normal" : "size-6"
      }
    >
      {isSecondary ? (
        isPending ? (
          t("restoring")
        ) : (
          t("unarchive")
        )
      ) : isPending ? (
        <ActivityMotion motion="spin" icon="Spinner" iconClassName="size-3" />
      ) : (
        <Icon name="ArchiveRestore" className="size-3" />
      )}
    </Button>
  );
}
