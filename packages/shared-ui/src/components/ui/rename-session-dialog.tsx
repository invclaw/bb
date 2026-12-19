import { useId, type FormEvent, type RefObject } from "react";
import { createSharedTranslator } from "../../lib/document-locale";
import { Button } from "./button";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog";
import { Input } from "./input";
import { RenameDialog } from "./rename-dialog";
import {
  useRenameSession,
  type RenameController,
  type RenameSession,
} from "./inline-rename";

const renameSessionDialogI18n = createSharedTranslator(
  "shared-ui-rename-session-dialog",
  {
    en: {
      renameThread: "Rename thread",
      renameProject: "Rename project",
      renameSection: "Rename section",
      renameEnvironment: "Rename environment",
      renameMachine: "Rename machine",
      descThread: "Choose a new name for this thread.",
      descProject: "Choose a new name for this project.",
      descSection: "Choose a new name for this section.",
      descEnvironment: "Choose a new name for this environment.",
      descMachine: "Choose a new name for this machine.",
      clearCustomName: "Clear custom name",
    },
    "zh-CN": {
      renameThread: "重命名会话",
      renameProject: "重命名项目",
      renameSection: "重命名分组",
      renameEnvironment: "重命名环境",
      renameMachine: "重命名设备",
      descThread: "为此会话设置新名称。",
      descProject: "为此项目设置新名称。",
      descSection: "为此分组设置新名称。",
      descEnvironment: "为此环境设置新名称。",
      descMachine: "为此设备设置新名称。",
      clearCustomName: "清除自定义名称",
    },
    "zh-TW": {
      renameThread: "重新命名對話",
      renameProject: "重新命名專案",
      renameSection: "重新命名分組",
      renameEnvironment: "重新命名環境",
      renameMachine: "重新命名裝置",
      descThread: "為此對話設定新名稱。",
      descProject: "為此專案設定新名稱。",
      descSection: "為此分組設定新名稱。",
      descEnvironment: "為此環境設定新名稱。",
      descMachine: "為此裝置設定新名稱。",
      clearCustomName: "清除自訂名稱",
    },
  },
);

const RENAME_TITLE_KEYS = {
  thread: "renameThread",
  project: "renameProject",
  section: "renameSection",
  environment: "renameEnvironment",
  machine: "renameMachine",
} as const;

const RENAME_DESC_KEYS = {
  thread: "descThread",
  project: "descProject",
  section: "descSection",
  environment: "descEnvironment",
  machine: "descMachine",
} as const;

export function RenameSessionDialog({
  controller,
}: {
  controller: RenameController;
}) {
  const session = useRenameSession(controller);
  const open = session?.presentation === "dialog";
  return (
    <RenameDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) controller.cancel();
      }}
      shellClassName="max-w-[24rem] sm:gap-3 sm:p-5"
    >
      {(inputRef) =>
        session?.presentation === "dialog" ? (
          <RenameSessionDialogContent
            session={session}
            controller={controller}
            inputRef={inputRef}
          />
        ) : null
      }
    </RenameDialog>
  );
}

function RenameSessionDialogContent({
  session,
  controller,
  inputRef,
}: {
  session: RenameSession;
  controller: RenameController;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const { t } = renameSessionDialogI18n.useTranslate();
  const titleText = t(RENAME_TITLE_KEYS[session.kind]);
  const descText = t(RENAME_DESC_KEYS[session.kind]);
  const inputId = useId();
  const errorId = useId();
  const isPending = Boolean(session.pending);
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void controller.save();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{titleText}</DialogTitle>
        <DialogDescription>{descText}</DialogDescription>
      </DialogHeader>
      <form className="space-y-3" onSubmit={handleSubmit}>
        <div className="space-y-1.5">
          <Input
            ref={inputRef}
            id={inputId}
            aria-label={session.label}
            aria-invalid={Boolean(session.error)}
            aria-describedby={session.error ? errorId : undefined}
            value={session.draft}
            placeholder={session.placeholder}
            autoCapitalize="sentences"
            autoCorrect="off"
            spellCheck={false}
            readOnly={isPending || session.cannotRetry}
            onChange={(event) => controller.change(event.target.value)}
          />
          {session.error ? (
            <p id={errorId} role="alert" className="text-sm text-destructive">
              {session.error}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          {session.onClear && session.name ? (
            <Button
              type="button"
              variant="outline"
              disabled={isPending || session.cannotRetry}
              onClick={() => void controller.save(true)}
            >
              {t("clearCustomName")}
            </Button>
          ) : null}
          <Button type="submit" disabled={isPending || session.cannotRetry}>
            {titleText}
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
