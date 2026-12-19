# Internationalization (i18n) Guide

bb uses a unified, zero-hardcoding internationalization architecture across the core app (`apps/app`) and plugins (`plugins/*`):

- **Core App (`apps/app`)**: Powered by a single `i18next` + `react-i18next` runtime (`apps/app/src/lib/i18n/i18next.ts`).
- **Plugins (`plugins/*`)**: Completely decoupled from Core via the 3-layer plugin localization contract (L1/L2 declarative sidecar files `locales/<bcp47>.json` + L3 runtime SDK `experimental_createPluginI18n` / `experimental_useLocale` / `experimental_getLocale`).
- **Locale Registry & Boot Resolution (`packages/domain/src/locale.ts`)**: Single source of truth for supported locales, BCP-47 browser fallback resolution, and the inline `index.html` boot script injected by `apps/app/vite-locale-boot.ts`.

---

## 1. Adding User-Visible Copy in Core (`apps/app`)

Never hardcode user-visible English/Chinese strings in JSX text, visible attributes (`placeholder`, `aria-label`, `title`, `label`, `description`), or toasts, and never branch on `locale === "zh-CN"` / `locale !== "en"` in business logic.

### Large route namespaces (lazy-loaded per language)

Use `createI18nNamespace` (e.g. `apps/app/src/lib/i18n/onboarding-messages.ts`, `settings-messages.ts`):

- Define English keys in `EN_<NAME>_MESSAGES`.
- Add matching translation packs under `apps/app/src/lib/i18n/locales/<locale>/<name>.ts`.
- Read via `useNamespaceI18n(myNamespace)` in React components.

### Module-scoped core namespaces

Use `createAppI18n` from `@/lib/i18n/create-namespace`:

```ts
import { createAppI18n } from "@/lib/i18n/create-namespace";

const myDialogI18n = createAppI18n("my-dialog", {
  en: { title: "Delete {name}?", confirm: "Delete" },
  "zh-CN": { title: "删除 {name}？", confirm: "删除" },
  "zh-TW": { title: "刪除 {name}？", confirm: "刪除" },
});
```

- Inside React components: `const { t } = myDialogI18n.useTranslate();`
- Outside React (helpers/toasts): `myDialogI18n.t("title", { name })` or `myDialogI18n.translate(locale, "title", { name })`.
- Interpolation uses `{param}` placeholders; placeholder names must match identically across all locales.

---

## 2. Adding a New Language (e.g. Japanese `ja`)

Adding a 4th language requires **zero edits to business components**:

1. **Register the locale** in `packages/domain/src/locale.ts` (`SUPPORTED_LOCALES`, e.g. `{ id: "ja", nativeLabel: "日本語", matchPrefixes: ["ja"] }`).
   - Zod schemas (`supportedLocaleSchema`, `appLocalePreferenceSchema`), browser fallback resolution (`resolveSystemLocale`), and the inline `index.html` boot script (`buildInlineLocaleBootScript`) update automatically.
2. **Add Core translation resources**:
   - Add `apps/app/src/lib/i18n/locales/ja/{onboarding,settings}.ts` and wire their dynamic `import()` loaders in `onboarding-messages.ts`, `settings-messages.ts`, and `preload-locale.ts`.
   - Add `"ja"` entries to `createAppI18n` catalogs as needed (any omitted key automatically falls back to English `en`).
3. **Add Plugin translations (optional, independently shippable)**:
   - Drop `plugins/<plugin>/locales/ja.json` (and optionally `ja-JP.json`) for L1/L2 metadata/commands/settings/navPanels/sidebarFooter.
   - Add `"ja"` entries to `experimental_createPluginI18n({ en: ..., ja: ... })` inside plugin React UIs.

---

## 3. Localizing Plugins (L1 / L2 / L3)

Core never hardcodes translations for any plugin. Every plugin owns its own translations:

### L1/L2 — Declarative Sidecar Files (`locales/<bcp47>.json`)

Place JSON catalogs under `plugins/<plugin>/locales/` (e.g. `zh-CN.json`, `zh-TW.json`, `ja.json`). Each file is capped at 128 KiB and validated against `pluginLocaleCatalogSchema` (`packages/domain/src/plugin-locale.ts`):

```json
{
  "manifest": { "name": "工作流", "description": "运行持久化 Agent 工作流。" },
  "commands": { "workflows.open": { "title": "打开工作流" } },
  "settings": {
    "timeout": { "label": "超时时间", "optionLabels": { "fast": "快速" } }
  },
  "navPanels": { "main": { "title": "工作流" } },
  "sidebarFooter": { "status": { "label": "工作流状态" } }
}
```

- `packages/plugin-build` automatically includes `locales/` in plugin runtime packages.
- The server merges BCP-47 fallback candidates (`zh.json` -> `zh-Hans.json` -> `zh-CN.json`) and serves them via `GET /api/v1/plugins/locales?locale=<bcp47>`.
- Plugin install, upgrade, reload, uninstall, and `plugins-changed` realtime events automatically invalidate cached plugin locale catalogs in the app.

### L3 — Plugin Frontend React UI (`@get-bb/plugin-sdk/app`)

Use the SDK runtime APIs inside plugin frontend code:

```ts
import { experimental_createPluginI18n } from "@get-bb/plugin-sdk/app";

export const myPluginI18n = experimental_createPluginI18n({
  en: { title: "Demo", items: "{count} items" },
  "zh-CN": { title: "示例", items: "{count} 项" },
  "zh-TW": { title: "範例", items: "{count} 項" },
});
```

- In React components: `const t = myPluginI18n.useT();` or `const { locale, t } = myPluginI18n.useI18n();`.
- Outside React: `myPluginI18n.t("title")` or `myPluginI18n.tFor(locale, "title")`.
- Vendored `@bb/plugin-registry` components automatically use the plugin SDK flavor (`lib/document-locale.ts` backed by `@get-bb/plugin-sdk/app`) with zero direct host DOM coupling.

---

## 4. Anti-Regression Checks & CI Guardrails

Run the automated i18n checker locally before committing:

```bash
pnpm run check:i18n
node --test scripts/check-i18n.test.mjs
```

`scripts/check-i18n.mjs` runs automatically in both `scripts/local-ci.mjs` (`plan-guards`) and `.github/workflows/ci.yml`, enforcing:

1. **Dictionary parity & placeholder integrity** across Core async namespaces, Core `createAppI18n` modules, plugin `experimental_createPluginI18n` catalogs, and plugin `locales/*.json` sidecar files.
2. **Locale branches**. Use dictionary lookup in business logic. The checker tracks literal comparisons, switch cases and `startsWith` on common locale identifiers (including `locale`, `language` and `lang`) outside the named locale infrastructure exceptions.
3. **Hardcoded UI copy**. Production JS/TS and JSX/TSX under `apps/app/src`, `packages/shared-ui/src` and every directory under `plugins` are scanned, including plugins without sidecars. The checker looks at JSX text and visible attributes (including `aria-roledescription`), dialog content, browser prompts and direct `toast`/`appToast` messages and inline descriptions. It follows conditional results, logical fallbacks, concatenation and template fragments. It skips test and generated directories, technical tokens and variable-only templates. This syntax check cannot resolve aliases, indirect options, arbitrary wrappers or copy held in variables. Review those manually.

### Reducing the baseline

`scripts/i18n-baseline.json` stores one entry per occurrence, grouped by file. The key includes the diagnostic kind and full whitespace-normalized text, with `{}` for template substitutions. The initial inventory comes from `5e67fe7a9a` and includes historical locale branches. Line moves are free. Adding a duplicate, replacing a message or moving it to a different file fails even if the total stays flat.

Use `node scripts/check-i18n.mjs --list` for locations. After translating old copy or removing branches, run the following and review the deletions. The write command rejects additions even with `--init`, which only initializes a missing baseline.

```bash
node scripts/check-i18n.mjs --write
pnpm run check:i18n
```
