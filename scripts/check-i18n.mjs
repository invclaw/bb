#!/usr/bin/env node
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(SCRIPT_DIR);
const require = createRequire(join(REPO_ROOT, "package.json"));
const ts = require("typescript");

const EXCLUDED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "generated",
  "bundled-types",
  "__fixtures__",
  "__snapshots__",
  "test",
  "tests",
  "testing",
  "e2e",
  ".turbo",
  ".vite",
  "stories",
]);

const EXCLUDED_FILE_RE =
  /\.(test|spec|stories)\.[cm]?[jt]sx?$|\.snap$|\.d\.ts$/u;

const NON_UI_JSX_ELEMENTS = new Set([
  "code",
  "pre",
  "kbd",
  "style",
  "script",
  "svg",
  "path",
  "title",
]);

const VISIBLE_JSX_ATTRS = new Set([
  "placeholder",
  "aria-label",
  "aria-roledescription",
  "aria-description",
  "aria-valuetext",
  "alt",
  "title",
  "label",
  "description",
  "submitLabel",
  "confirmLabel",
  "cancelLabel",
  "emptyText",
  "mobileTitle",
  "hint",
]);

const TOAST_OBJECT_NAMES = new Set(["toast", "appToast"]);
const TOAST_METHODS = new Set([
  "error",
  "success",
  "info",
  "warning",
  "message",
  "loading",
]);

const LOCALE_BRANCH_ALLOWLIST = new Set([
  "apps/app/src/hooks/useAppLocale.ts",
  "apps/app/src/lib/i18n/i18next.ts",
  "apps/app/src/lib/i18n/create-namespace.ts",
  "apps/app/src/lib/i18n/preload-locale.ts",
  "apps/app/src/lib/i18n/onboarding-messages.ts",
  "apps/app/src/lib/i18n/settings-messages.ts",
  "apps/app/src/components/plugin/plugins-i18n.ts",
  "apps/app/src/lib/command-palette/palette-i18n.ts",
  "apps/app/src/lib/plugin-locales.ts",
  "apps/app/src/lib/relative-time.ts",
]);

const LOCALE_TAG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u;
const MAX_PLUGIN_LOCALE_BYTES = 128 * 1024;
const ALLOWED_PLUGIN_LOCALE_SECTIONS = new Set([
  "manifest",
  "themes",
  "commands",
  "settings",
  "navPanels",
  "sidebarFooter",
]);

const TECHNICAL_TOKEN_RE =
  /^(?:https?:\/\/|mailto:|\/[A-Za-z0-9_./:-]*|[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+|\$[A-Za-z0-9_]+|#[0-9A-Fa-f]{3,8}|[A-Z0-9_./:+=-]{1,12}|(?:Cmd|Ctrl|Alt|Opt|Shift|Enter|Esc|Tab|Space|Meta)(?:\+[A-Za-z0-9]+)*|bb|Git|GitHub|SSH|HTTPS|HTTP|URL|API|CLI|MCP|JSON|YAML|HTML|CSS|JS|TS|SQL|PR|ID|OS|UI|UX|AI|LLM|OAuth|Token|localhost|127\.0\.0\.1|UTF-8|POSIX|Ctrl|Cmd|Shift|Alt|px|ms|KB|MB|GB)$/u;

function toPosix(relPath) {
  return relPath.split(sep).join("/");
}

function collectFiles(rootDir, dirPath, predicate) {
  if (!existsSync(dirPath)) return [];
  const results = [];
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(rootDir, fullPath, predicate));
    } else if (entry.isFile()) {
      const rel = toPosix(relative(rootDir, fullPath));
      if (!EXCLUDED_FILE_RE.test(rel) && predicate(rel, fullPath)) {
        results.push({ rel, fullPath });
      }
    }
  }
  return results;
}

function parseSource(fullPath, content) {
  return ts.createSourceFile(
    fullPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    fullPath.endsWith(".tsx") || fullPath.endsWith(".jsx")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS,
  );
}

function extractPlaceholders(text) {
  const tokens = new Set();
  for (const match of text.matchAll(/\{([a-zA-Z0-9_]+)\}/gu)) {
    tokens.add(match[1]);
  }
  return [...tokens].sort();
}

function getPropertyKeyName(propName) {
  if (ts.isIdentifier(propName)) return propName.text;
  if (
    ts.isStringLiteral(propName) ||
    ts.isNoSubstitutionTemplateLiteral(propName)
  ) {
    return propName.text;
  }
  if (ts.isNumericLiteral(propName)) return propName.text;
  return null;
}

function getStaticStringValue(expr) {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  if (ts.isParenthesizedExpression(expr)) {
    return getStaticStringValue(expr.expression);
  }
  if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return getStaticStringValue(expr.expression);
  }
  return null;
}

function extractStringMapObject(objExpr) {
  if (!ts.isObjectLiteralExpression(objExpr)) return null;
  const entries = new Map();
  let hasSpread = false;
  for (const prop of objExpr.properties) {
    if (ts.isSpreadAssignment(prop)) {
      hasSpread = true;
      continue;
    }
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = getPropertyKeyName(prop.name);
    if (key === null) continue;
    const value = getStaticStringValue(prop.initializer);
    entries.set(key, value);
  }
  return { entries, hasSpread };
}

function compareCatalogMaps(label, baseMap, localeName, targetMap, errors) {
  for (const [key, baseVal] of baseMap.entries) {
    if (!targetMap.entries.has(key)) {
      errors.push(`${label}: locale "${localeName}" is missing key "${key}"`);
      continue;
    }
    const targetVal = targetMap.entries.get(key);
    if (typeof targetVal === "string" && targetVal.trim().length === 0) {
      errors.push(
        `${label}: locale "${localeName}" has empty string for key "${key}"`,
      );
      continue;
    }
    if (typeof baseVal === "string" && typeof targetVal === "string") {
      const basePh = extractPlaceholders(baseVal);
      const targetPh = extractPlaceholders(targetVal);
      if (basePh.join(",") !== targetPh.join(",")) {
        errors.push(
          `${label}: placeholder mismatch for "${key}" in "${localeName}" (en: [${basePh.join(", ")}], ${localeName}: [${targetPh.join(", ")}])`,
        );
      }
    }
  }
  if (!baseMap.hasSpread) {
    for (const key of targetMap.entries.keys()) {
      if (!baseMap.entries.has(key)) {
        errors.push(
          `${label}: locale "${localeName}" has extra key "${key}" not present in "en"`,
        );
      }
    }
  }
}

function extractExportedStringObject(filePath) {
  if (!existsSync(filePath)) return null;
  const text = readFileSync(filePath, "utf8");
  const sf = parseSource(filePath, text);
  const declaredObjects = new Map();
  let defaultExportName = null;
  let found = null;
  function unwrap(expr) {
    if (
      ts.isAsExpression(expr) ||
      ts.isSatisfiesExpression(expr) ||
      ts.isParenthesizedExpression(expr)
    ) {
      return unwrap(expr.expression);
    }
    return expr;
  }
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          const unwrapped = unwrap(decl.initializer);
          if (ts.isObjectLiteralExpression(unwrapped)) {
            const parsed = extractStringMapObject(unwrapped);
            declaredObjects.set(decl.name.text, parsed);
            if (/^EN_.*_MESSAGES$/u.test(decl.name.text)) {
              found = parsed;
            }
          }
        }
      }
    } else if (ts.isExportAssignment(stmt)) {
      const unwrapped = unwrap(stmt.expression);
      if (ts.isObjectLiteralExpression(unwrapped)) {
        found = extractStringMapObject(unwrapped);
      } else if (ts.isIdentifier(unwrapped)) {
        defaultExportName = unwrapped.text;
      }
    }
  }
  if (found === null && defaultExportName !== null) {
    found = declaredObjects.get(defaultExportName) ?? null;
  }
  return found;
}

function checkCoreAsyncNamespaces(rootDir, errors) {
  const i18nDir = join(rootDir, "apps", "app", "src", "lib", "i18n");
  const pairs = [
    {
      name: "onboarding",
      enFile: join(i18nDir, "onboarding-messages.ts"),
      localeFiles: {
        "zh-CN": join(i18nDir, "locales", "zh-CN", "onboarding.ts"),
        "zh-TW": join(i18nDir, "locales", "zh-TW", "onboarding.ts"),
      },
    },
    {
      name: "settings",
      enFile: join(i18nDir, "settings-messages.ts"),
      localeFiles: {
        "zh-CN": join(i18nDir, "locales", "zh-CN", "settings.ts"),
        "zh-TW": join(i18nDir, "locales", "zh-TW", "settings.ts"),
      },
    },
  ];
  for (const pair of pairs) {
    const enMap = extractExportedStringObject(pair.enFile);
    if (!enMap) continue;
    for (const [locale, localePath] of Object.entries(pair.localeFiles)) {
      const targetMap = extractExportedStringObject(localePath);
      if (!targetMap) {
        errors.push(
          `Core namespace "${pair.name}": missing locale file ${toPosix(relative(rootDir, localePath))}`,
        );
        continue;
      }
      compareCatalogMaps(`core:${pair.name}`, enMap, locale, targetMap, errors);
    }
  }
}

function checkInlineCatalogCall(
  rel,
  sf,
  node,
  isAppI18n,
  seenNamespaces,
  errors,
) {
  const catalogArg = isAppI18n ? node.arguments[1] : node.arguments[0];
  if (isAppI18n) {
    const nsArg = node.arguments[0];
    const nsVal = nsArg ? getStaticStringValue(nsArg) : null;
    if (nsVal !== null) {
      const prev = seenNamespaces.get(nsVal);
      if (prev !== undefined) {
        errors.push(
          `Duplicate createAppI18n namespace "${nsVal}" in ${rel} (already declared in ${prev})`,
        );
      } else {
        seenNamespaces.set(nsVal, rel);
      }
    }
  }
  if (!catalogArg || !ts.isObjectLiteralExpression(catalogArg)) return;
  const localeMaps = new Map();
  for (const prop of catalogArg.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const localeName = getPropertyKeyName(prop.name);
    if (localeName === null) continue;
    if (ts.isObjectLiteralExpression(prop.initializer)) {
      const parsed = extractStringMapObject(prop.initializer);
      if (parsed) localeMaps.set(localeName, parsed);
    }
  }
  const enMap = localeMaps.get("en");
  if (!enMap) return;
  for (const [localeName, targetMap] of localeMaps) {
    if (localeName === "en") {
      for (const [key, val] of targetMap.entries) {
        if (typeof val === "string" && val.trim().length === 0) {
          errors.push(`${rel}: "en" has empty string for key "${key}"`);
        }
      }
      continue;
    }
    compareCatalogMaps(rel, enMap, localeName, targetMap, errors);
  }
}

function checkPluginSidecarLocales(rootDir, errors) {
  const pluginsDir = join(rootDir, "plugins");
  if (!existsSync(pluginsDir)) return;
  const pluginDirs = readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const pluginEntry of pluginDirs) {
    const localesDir = join(pluginsDir, pluginEntry.name, "locales");
    if (!existsSync(localesDir)) continue;
    const files = readdirSync(localesDir)
      .filter((name) => name.endsWith(".json"))
      .sort();
    const parsedByLocale = new Map();

    for (const fileName of files) {
      const fullPath = join(localesDir, fileName);
      const rel = toPosix(relative(rootDir, fullPath));
      const tag = fileName.slice(0, -".json".length);
      if (!LOCALE_TAG_RE.test(tag)) {
        errors.push(`${rel}: invalid BCP-47 locale filename "${fileName}"`);
        continue;
      }
      const stat = statSync(fullPath);
      if (stat.size > MAX_PLUGIN_LOCALE_BYTES) {
        errors.push(
          `${rel}: exceeds ${MAX_PLUGIN_LOCALE_BYTES} byte limit (${stat.size} bytes)`,
        );
        continue;
      }
      let json;
      try {
        json = JSON.parse(readFileSync(fullPath, "utf8"));
      } catch (error) {
        errors.push(`${rel}: invalid JSON (${error.message})`);
        continue;
      }
      if (json === null || typeof json !== "object" || Array.isArray(json)) {
        errors.push(`${rel}: root must be a JSON object`);
        continue;
      }
      for (const section of Object.keys(json)) {
        if (!ALLOWED_PLUGIN_LOCALE_SECTIONS.has(section)) {
          errors.push(`${rel}: unknown top-level section "${section}"`);
        }
      }
      const checkNonEmptyStrings = (value, pathParts) => {
        if (typeof value === "string") {
          if (value.trim().length === 0) {
            errors.push(`${rel}: empty string at ${pathParts.join(".")}`);
          }
          return;
        }
        if (value && typeof value === "object" && !Array.isArray(value)) {
          for (const [k, v] of Object.entries(value)) {
            checkNonEmptyStrings(v, [...pathParts, k]);
          }
        }
      };
      checkNonEmptyStrings(json, []);
      parsedByLocale.set(tag, json);
    }

    const zhCn = parsedByLocale.get("zh-CN");
    const zhTw = parsedByLocale.get("zh-TW");
    if (zhCn && zhTw) {
      const collectKeys = (obj, prefix = "") => {
        const keys = new Set();
        if (!obj || typeof obj !== "object") return keys;
        for (const [k, v] of Object.entries(obj)) {
          const next = prefix ? `${prefix}.${k}` : k;
          if (typeof v === "string") {
            keys.add(next);
          } else if (v && typeof v === "object" && !Array.isArray(v)) {
            for (const nested of collectKeys(v, next)) keys.add(nested);
          }
        }
        return keys;
      };
      const cnKeys = collectKeys(zhCn);
      const twKeys = collectKeys(zhTw);
      const relPlugin = `plugins/${pluginEntry.name}/locales`;
      for (const key of cnKeys) {
        if (!twKeys.has(key)) {
          errors.push(
            `${relPlugin}/zh-TW.json: missing key "${key}" present in zh-CN.json`,
          );
        }
      }
      for (const key of twKeys) {
        if (!cnKeys.has(key)) {
          errors.push(
            `${relPlugin}/zh-CN.json: missing key "${key}" present in zh-TW.json`,
          );
        }
      }
    }
  }
}

function isLocaleIdentifier(expr) {
  if (ts.isPropertyAccessExpression(expr)) return isLocaleIdentifier(expr.name);
  return (
    ts.isIdentifier(expr) &&
    /^(?:locale|resolvedLocale|activeLocale|currentLocale|uiLocale|lang|language)$/u.test(
      expr.text,
    )
  );
}

function localeBranch(node) {
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "startsWith" &&
    isLocaleIdentifier(node.expression.expression)
  ) {
    const tag = node.arguments[0] && getStaticStringValue(node.arguments[0]);
    if (tag && LOCALE_TAG_RE.test(tag.replace(/-$/u, "")))
      return `${node.expression.getText()}(${tag})`;
  }
  if (
    ts.isCaseClause(node) &&
    isLocaleIdentifier(node.parent.parent.expression)
  ) {
    const tag = getStaticStringValue(node.expression);
    if (tag && LOCALE_TAG_RE.test(tag)) return `case ${tag}`;
  }
  if (!ts.isBinaryExpression(node)) return null;
  const op = ts.tokenToString(node.operatorToken.kind);
  if (!["===", "!==", "==", "!="].includes(op)) return null;
  for (const [subject, value] of [
    [node.left, node.right],
    [node.right, node.left],
  ]) {
    const tag = getStaticStringValue(value);
    if (tag && LOCALE_TAG_RE.test(tag) && isLocaleIdentifier(subject))
      return `${subject.getText()} ${op} ${tag}`;
  }
  return null;
}

export function isUserVisibleTextLiteral(raw) {
  const trimmed = raw.replace(/\s+/gu, " ").trim();
  if (
    /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(
      trimmed,
    )
  )
    return true;
  if (trimmed.length < 2) return false;
  if (TECHNICAL_TOKEN_RE.test(trimmed)) return false;
  if (/^[a-z]{2,}$/u.test(trimmed)) return true;
  if (/^(?:[a-z0-9_-]+:)?[a-z0-9_/-]+(?:\.[a-z0-9_-]+)*$/u.test(trimmed))
    return false;
  if (/^--[a-z0-9-]+$/u.test(trimmed)) return false;
  if (trimmed.includes("{{") || trimmed.includes("}}")) return false;
  if (/^[a-z]+(?:[A-Z][a-z0-9]+)+$/u.test(trimmed)) return false;
  if (/^[A-Z][A-Z0-9_]+$/u.test(trimmed)) return false;
  return /\p{L}{2,}/u.test(trimmed);
}

function getJsxTagName(tagNameNode) {
  if (ts.isIdentifier(tagNameNode)) return tagNameNode.text;
  if (ts.isPropertyAccessExpression(tagNameNode)) return tagNameNode.name.text;
  return "";
}

function scanUserVisibleLiteralsInFile(rel, sf) {
  const occurrences = [];
  const checkBranches = !LOCALE_BRANCH_ALLOWLIST.has(rel);

  function record(node, kind, value) {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    occurrences.push({
      file: rel,
      line: pos.line + 1,
      column: pos.character + 1,
      kind,
      text: value.replace(/\s+/gu, " ").trim(),
    });
  }

  function scanValue(expr, kind) {
    if (!expr) return;
    if (
      ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isSatisfiesExpression(expr)
    ) {
      scanValue(expr.expression, kind);
    } else if (ts.isConditionalExpression(expr)) {
      scanValue(expr.whenTrue, kind);
      scanValue(expr.whenFalse, kind);
    } else if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind;
      if (
        [
          ts.SyntaxKind.BarBarToken,
          ts.SyntaxKind.QuestionQuestionToken,
          ts.SyntaxKind.PlusToken,
        ].includes(op)
      ) {
        scanValue(expr.left, kind);
        scanValue(expr.right, kind);
      } else if (op === ts.SyntaxKind.AmpersandAmpersandToken)
        scanValue(expr.right, kind);
    } else if (ts.isTemplateExpression(expr)) {
      const parts = [
        expr.head.text,
        ...expr.templateSpans.map((span) => span.literal.text),
      ];
      if (parts.some(isUserVisibleTextLiteral))
        record(expr, kind, parts.join("{}"));
      for (const span of expr.templateSpans) scanValue(span.expression, kind);
    } else {
      const text = getStaticStringValue(expr);
      if (text !== null && isUserVisibleTextLiteral(text))
        record(expr, kind, text);
    }
  }

  function visit(node, inNonUiTag) {
    if (checkBranches) {
      const branch = localeBranch(node);
      if (branch) record(node, "hardcoded locale branch", branch);
    }
    if (
      ts.isJsxExpression(node) &&
      !inNonUiTag &&
      !ts.isJsxAttribute(node.parent)
    ) {
      scanValue(node.expression, "jsx-text");
    }

    if (ts.isJsxElement(node)) {
      const tagName = getJsxTagName(node.openingElement.tagName);
      const nextNonUi = inNonUiTag || NON_UI_JSX_ELEMENTS.has(tagName);
      visit(node.openingElement, nextNonUi);
      for (const child of node.children) {
        visit(child, nextNonUi);
      }
      return;
    }

    if (ts.isJsxSelfClosingElement(node)) {
      const tagName = getJsxTagName(node.tagName);
      const nextNonUi = inNonUiTag || NON_UI_JSX_ELEMENTS.has(tagName);
      visit(node.attributes, nextNonUi);
      return;
    }

    if (ts.isJsxText(node) && !inNonUiTag) {
      const text = node.getText(sf);
      if (isUserVisibleTextLiteral(text)) {
        record(node, "jsx-text", text);
      }
      return;
    }

    if (ts.isJsxAttribute(node) && !inNonUiTag) {
      const attrName = ts.isIdentifier(node.name)
        ? node.name.text
        : node.name.getText(sf);
      if (VISIBLE_JSX_ATTRS.has(attrName) && node.initializer) {
        scanValue(
          ts.isJsxExpression(node.initializer)
            ? node.initializer.expression
            : node.initializer,
          `jsx-attr:${attrName}`,
        );
      }
    }

    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const dialogName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee) &&
            ts.isIdentifier(callee.expression) &&
            callee.expression.text === "window"
          ? callee.name.text
          : null;
      if (dialogName && ["alert", "confirm", "prompt"].includes(dialogName)) {
        scanValue(node.arguments[0], "dialog");
      }
      let isToast = false;
      if (
        ts.isIdentifier(node.expression) &&
        TOAST_OBJECT_NAMES.has(node.expression.text)
      ) {
        isToast = true;
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        TOAST_OBJECT_NAMES.has(node.expression.expression.text) &&
        TOAST_METHODS.has(node.expression.name.text)
      ) {
        isToast = true;
      }
      if (isToast) {
        scanValue(node.arguments[0], "toast");
        const secondArg = node.arguments[1];
        if (secondArg && ts.isObjectLiteralExpression(secondArg)) {
          for (const prop of secondArg.properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            const propKey = getPropertyKeyName(prop.name);
            if (propKey === "description") {
              scanValue(prop.initializer, "toast-description");
            }
          }
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, inNonUiTag));
  }

  visit(sf, false);
  return occurrences;
}

export function scanRepository(rootDir) {
  const errors = [];
  const literalCounts = {};
  const literalOccurrences = [];
  const seenNamespaces = new Map();

  checkCoreAsyncNamespaces(rootDir, errors);
  checkPluginSidecarLocales(rootDir, errors);

  const codeFiles = [
    "apps/app/src",
    "packages/shared-ui/src",
    "plugins",
  ].flatMap((dir) =>
    collectFiles(rootDir, join(rootDir, dir), (rel) => /\.[jt]sx?$/u.test(rel)),
  );

  for (const { rel, fullPath } of codeFiles) {
    const content = readFileSync(fullPath, "utf8");
    const sf = parseSource(fullPath, content);

    function visitCatalogs(node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (node.expression.text === "createAppI18n") {
          checkInlineCatalogCall(rel, sf, node, true, seenNamespaces, errors);
        } else if (node.expression.text === "experimental_createPluginI18n") {
          checkInlineCatalogCall(rel, sf, node, false, seenNamespaces, errors);
        }
      }
      ts.forEachChild(node, visitCatalogs);
    }
    visitCatalogs(sf);

    const hits = scanUserVisibleLiteralsInFile(rel, sf);
    if (hits.length > 0) {
      literalCounts[rel] = hits.length;
      literalOccurrences.push(...hits);
    }
  }

  const sortedCounts = Object.fromEntries(
    Object.entries(literalCounts).sort(([a], [b]) => a.localeCompare(b)),
  );
  const totalLiterals = Object.values(sortedCounts).reduce(
    (sum, n) => sum + n,
    0,
  );

  return {
    errors,
    scannedFiles: codeFiles.length,
    literalCounts: sortedCounts,
    literalOccurrences,
    totalLiterals,
  };
}

export function runI18nCheck({
  rootDir,
  write = false,
  init = false,
  list = false,
} = {}) {
  const targetRoot = rootDir ?? process.env.BB_I18N_CHECK_ROOT ?? REPO_ROOT;
  const baselinePath = join(targetRoot, "scripts", "i18n-baseline.json");
  const result = scanRepository(targetRoot);
  const failures = [...result.errors];

  if (list) {
    for (const hit of result.literalOccurrences) {
      process.stdout.write(
        `${hit.file}:${hit.line}:${hit.column} [${hit.kind}] ${JSON.stringify(hit.text)}\n`,
      );
    }
  }

  const exists = existsSync(baselinePath);
  if (!exists && !(write && init)) {
    failures.push("Missing i18n baseline file");
    return { ok: false, failures, result };
  }
  const baseline = exists
    ? JSON.parse(readFileSync(baselinePath, "utf8"))
    : { version: 2, files: {} };
  if (baseline.version !== 2) {
    failures.push("Expected version 2 of scripts/i18n-baseline.json");
    return { ok: false, failures, result };
  }

  const remaining = new Map();
  for (const [file, entries] of Object.entries(baseline.files)) {
    const counts = new Map();
    for (const entry of entries)
      counts.set(entry, (counts.get(entry) ?? 0) + 1);
    remaining.set(file, counts);
  }
  const files = {};
  for (const hit of result.literalOccurrences) {
    const key = `[${hit.kind}] ${hit.text}`;
    (files[hit.file] ??= []).push(key);
    const counts = remaining.get(hit.file);
    const allowed = counts?.get(key) ?? 0;
    if (allowed) counts.set(key, allowed - 1);
    else if (exists)
      failures.push(`${hit.file}:${hit.line}:${hit.column}: New ${key}`);
  }
  if (!write) {
    for (const [file, counts] of remaining) {
      if ([...counts.values()].some((n) => n > 0))
        failures.push(
          `${file}: baseline decreased, run node scripts/check-i18n.mjs --write`,
        );
    }
  } else if (!failures.length) {
    for (const entries of Object.values(files)) entries.sort();
    const payload = { version: 2, total: result.totalLiterals, files };
    writeFileSync(
      baselinePath,
      `${JSON.stringify(payload, null, 2)}\n`,
      "utf8",
    );
  }

  return {
    ok: failures.length === 0,
    failures,
    result,
  };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const write = args.has("--write");
  const init = args.has("--init");
  const list = args.has("--list");
  const outcome = runI18nCheck({ write, init, list });
  if (!outcome.ok) {
    process.stderr.write(
      `i18n check failed (${outcome.failures.length} issue(s)):\n`,
    );
    for (const failure of outcome.failures) {
      process.stderr.write(`- ${failure}\n`);
    }
    process.exit(1);
  }
  process.stdout.write(
    `i18n check passed (dictionaries valid, ${outcome.result.scannedFiles} source files scanned, ${outcome.result.totalLiterals} tracked baseline occurrences across ${Object.keys(outcome.result.literalCounts).length} files).\n`,
  );
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main();
}
