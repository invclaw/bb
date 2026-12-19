import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runI18nCheck } from "./check-i18n.mjs";

function createFixture(files) {
  const dir = mkdtempSync(join(tmpdir(), "bb-check-i18n-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

const VALID_BASELINE = JSON.stringify({
  version: 2,
  total: 0,
  files: {},
});

const VALID_COMPONENT = `
import { createAppI18n } from "@/lib/i18n/create-namespace";

const sampleI18n = createAppI18n("sample-widget", {
  en: {
    save: "Save {count} items",
    placeholder: "Search items…",
    close: "Close dialog",
    savedToast: "Saved changes",
  },
  "zh-CN": {
    save: "保存 {count} 个项目",
    placeholder: "搜索项目…",
    close: "关闭弹窗",
    savedToast: "已保存更改",
  },
  "zh-TW": {
    save: "儲存 {count} 個項目",
    placeholder: "搜尋項目…",
    close: "關閉對話框",
    savedToast: "已儲存變更",
  },
});

export function SampleWidget() {
  const { t } = sampleI18n.useTranslate();
  console.warn("Internal diagnostic log should not trigger i18n check");
  const endpoint = "/api/v1/system/config";
  const docsUrl = "https://example.com/docs";
  return (
    <div className="flex items-center gap-2" data-endpoint={endpoint} data-url={docsUrl}>
      <input placeholder={t("placeholder")} />
      <button aria-label={t("close")} onClick={() => toast.success(t("savedToast"))}>
        {t("save", { count: 2 })}
      </button>
      <code>npm install @get-bb/plugin-sdk</code>
    </div>
  );
}
`;

await test("passes on properly translated TSX, non-UI strings, URLs, logs, and test files", () => {
  const dir = createFixture({
    "scripts/i18n-baseline.json": VALID_BASELINE,
    "apps/app/src/components/SampleWidget.tsx": VALID_COMPONENT,
    "apps/app/src/components/SampleWidget.test.tsx": `
      export function TestHarness() {
        return <button>Hardcoded test button text is ignored</button>;
      }
    `,
    "apps/app/src/components/SampleWidget.stories.tsx": `
      export function Story() {
        return <button>Hardcoded story copy is ignored</button>;
      }
    `,
  });
  try {
    const result = runI18nCheck({ rootDir: dir });
    assert.equal(result.ok, true, result.failures.join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("fails on hardcoded button text, placeholder, aria-label, toast, and dialog copy", () => {
  const cases = [
    {
      name: "button JSX text",
      code: `export function A() { return <button>Save changes</button>; }`,
      pattern: /jsx-text/,
    },
    {
      name: "input placeholder",
      code: `export function B() { return <input placeholder="Enter project name" />; }`,
      pattern: /jsx-attr:placeholder/,
    },
    {
      name: "aria-label",
      code: `export function C() { return <button aria-label="Close settings panel" />; }`,
      pattern: /jsx-attr:aria-label/,
    },
    {
      name: "toast error",
      code: `export function D() { toast.error("Failed to save settings"); return <div />; }`,
      pattern: /\[toast\]/,
    },
    {
      name: "dialog copy",
      code: `export function E() { return <DialogTitle>Delete this item?</DialogTitle>; }`,
      pattern: /jsx-text/,
    },
  ];

  for (const testCase of cases) {
    const dir = createFixture({
      "scripts/i18n-baseline.json": VALID_BASELINE,
      "apps/app/src/components/Target.tsx": testCase.code,
    });
    try {
      const result = runI18nCheck({ rootDir: dir });
      assert.equal(result.ok, false, `Expected ${testCase.name} to fail`);
      assert.match(result.failures.join("\n"), testCase.pattern);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

await test("fails on business-layer hardcoded locale branches (zh-CN or !== en)", () => {
  const dir = createFixture({
    "scripts/i18n-baseline.json": VALID_BASELINE,
    "apps/app/src/lib/bad-branch.ts": `
      export function label(locale: string) {
        return locale === "zh-CN" ? "关闭" : "Off";
      }
    `,
    "plugins/demo/app.tsx": `
      export function format(locale: string) {
        return locale !== "en" ? "非英文" : "English";
      }
    `,
  });
  try {
    const result = runI18nCheck({ rootDir: dir });
    assert.equal(result.ok, false);
    const combined = result.failures.join("\n");
    assert.match(combined, /bad-branch\.ts.*hardcoded locale branch/);
    assert.match(combined, /plugins\/demo\/app\.tsx.*hardcoded locale branch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("fails on missing dictionary keys, extra keys, empty values, and placeholder mismatches", () => {
  const dir = createFixture({
    "scripts/i18n-baseline.json": VALID_BASELINE,
    "apps/app/src/lib/broken-dict.ts": `
      import { createAppI18n } from "@/lib/i18n/create-namespace";
      export const brokenI18n = createAppI18n("broken", {
        en: {
          greeting: "Hello {name}",
          onlyInEn: "Only English",
        },
        "zh-CN": {
          greeting: "你好 {user}",
          extraKey: "多余的键",
        },
        "zh-TW": {
          greeting: "   ",
          onlyInEn: "僅英文",
        },
      });
    `,
  });
  try {
    const result = runI18nCheck({ rootDir: dir });
    assert.equal(result.ok, false);
    const combined = result.failures.join("\n");
    assert.match(combined, /placeholder mismatch for "greeting" in "zh-CN"/);
    assert.match(combined, /locale "zh-CN" is missing key "onlyInEn"/);
    assert.match(combined, /locale "zh-CN" has extra key "extraKey"/);
    assert.match(
      combined,
      /locale "zh-TW" has empty string for key "greeting"/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("per-file ratchet rejects removing a literal from file A while adding a new one to file B", () => {
  const dir = createFixture({
    "scripts/i18n-baseline.json": JSON.stringify({
      version: 2,
      total: 1,
      files: {
        "apps/app/src/components/OldFile.tsx": [
          "[jsx-text] Untranslated button",
        ],
      },
    }),
    "apps/app/src/components/OldFile.tsx": `export function OldFile() { return <div />; }`,
    "apps/app/src/components/NewFile.tsx": `export function NewFile() { return <button>Untranslated button</button>; }`,
  });
  try {
    const result = runI18nCheck({ rootDir: dir });
    assert.equal(result.ok, false);
    assert.match(
      result.failures.join("\n"),
      /NewFile\.tsx.*New \[jsx-text\] Untranslated button/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("validates plugin sidecar locales/*.json parity and schema", () => {
  const dir = createFixture({
    "scripts/i18n-baseline.json": VALID_BASELINE,
    "plugins/demo/locales/zh-CN.json": JSON.stringify({
      manifest: { name: "示例" },
      commands: { "demo.run": { title: "运行" } },
    }),
    "plugins/demo/locales/zh-TW.json": JSON.stringify({
      manifest: { name: "範例" },
      unknownSection: {},
    }),
  });
  try {
    const result = runI18nCheck({ rootDir: dir });
    assert.equal(result.ok, false);
    const combined = result.failures.join("\n");
    assert.match(combined, /unknown top-level section "unknownSection"/);
    assert.match(combined, /missing key "commands\.demo\.run\.title"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("detects exactly the ten UI strings in the source coverage matrix", (t) => {
  const rootDir = createFixture({
    "scripts/i18n-baseline.json": VALID_BASELINE,
    "apps/app/src/Case.tsx": `export const a=<div>
<button>Save current changes</button>
<input placeholder="Search all messages"/>
<Custom title="Select this folder"/>
<span>{t("already.translated")}</span>
</div>;
toast.success("Copied to clipboard");
console.warn("Background task stopped");
const selector = "[data-check='active']";`,
    "packages/shared-ui/src/Case.tsx":
      "export const x=<button>Remove this item</button>;",
    "plugins/fresh/app.tsx":
      "export const x=<button>Create new profile</button>;",
    "plugins/known/app.tsx":
      "export const x=<button>Export project data</button>;",
    "plugins/known/locales/zh-CN.json": "{}",
    "apps/app/src/notice.ts": `appToast.error("Upload failed", {
 description:"Choose another file"});
console.error("Connection reset by peer");
logger.info("Starting background worker");
const route="/api/v1/jobs";
throw new Error("Internal invariant violated");
toast.success(\`Saved \${name} successfully\`);`,
  });
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const { result, ok } = runI18nCheck({ rootDir });
  assert.equal(ok, false);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(
    result.literalOccurrences.map((hit) => hit.text).sort(),
    [
      "Save current changes",
      "Search all messages",
      "Select this folder",
      "Copied to clipboard",
      "Remove this item",
      "Create new profile",
      "Export project data",
      "Upload failed",
      "Choose another file",
      "Saved {} successfully",
    ].sort(),
  );
});

await test("covers carousel roles, application URL fallback, dialog and conditional copy", (t) => {
  const rootDir = createFixture({
    "scripts/i18n-baseline.json": VALID_BASELINE,
    "packages/shared-ui/src/carousel.tsx": `const x=<div aria-roledescription="carousel"><div aria-roledescription="slide"/></div>`,
    "apps/app/src/application-url.ts": `appToast.error(ok ? t("key") : "Couldn't open application link", {
 description: error instanceof Error ? error.message : "Check that the destination app is installed."
 });
 toast(\`\${entry.hostName}: \${entry.errorMessage}\`);
 toast(t("done"),{description: failed && \`Retry \${name}\`});
 window.confirm("Delete this item?");`,
    "plugins/fresh/Dialog.tsx": `const x=<Dialog title={busy ? "Please wait" : t("title")}>{ok && "Done"}</Dialog>`,
  });
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  assert.deepEqual(
    runI18nCheck({ rootDir })
      .result.literalOccurrences.map((h) => h.text)
      .sort(),
    [
      "carousel",
      "slide",
      "Couldn't open application link",
      "Check that the destination app is installed.",
      "Retry {}",
      "Delete this item?",
      "Please wait",
      "Done",
    ].sort(),
  );
});

await test("only line moves and reductions preserve the literal multiset", (t) => {
  const file = "apps/app/src/edit.tsx";
  const prefix = "Long text ".repeat(10);
  const button = (suffix) => `<button>${prefix}${suffix}</button>`;
  const rootDir = createFixture({
    "scripts/placeholder": "",
    [file]: `<>${button("one")}${button("two")}</>`,
  });
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const check = (write = false) => runI18nCheck({ rootDir, write }).ok;
  assert.equal(runI18nCheck({ rootDir, write: true, init: true }).ok, true);
  const edit = (contents) => writeFileSync(join(rootDir, file), contents);
  edit(`\n<>\n${button("two")}\n${button("one")}</>`);
  assert.equal(check(), true);
  for (const suffix of ["three", "one"]) {
    edit(`<>${button("one")}${button(suffix)}</>`);
    assert.equal(check(), false);
    assert.equal(check(true), false);
  }
  edit(button("one"));
  assert.equal(check(), false);
  assert.equal(check(true), true);
  assert.equal(check(), true);
});

await test("shared and plugin locale branches use the same ratchet as App copy", (t) => {
  const rootDir = createFixture({
    "scripts/i18n-baseline.json": VALID_BASELINE,
    "packages/shared-ui/src/sign-in-panel.tsx":
      'const label = locale === "zh-TW" || locale === "zh-CN" ? "完成" : "Complete";',
    "plugins/fresh/branch.ts": `switch(state.language){case "pt-BR": break;}
 if ("en" === currentLocale || lang.startsWith("ja")) show();`,
  });
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const outcome = runI18nCheck({ rootDir, write: true, init: true });
  assert.equal(outcome.ok, false);
  assert.equal(
    outcome.failures.filter((msg) => msg.includes("hardcoded locale branch"))
      .length,
    5,
  );
});
