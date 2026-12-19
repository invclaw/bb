import { DEFAULT_LOCALE } from "@bb/domain";

export const CORE_BUNDLE_PACK_NAME = "core";

export type CoreLocaleBundle = Readonly<
  Record<string, Readonly<Record<string, string>>>
>;

export type CoreLocaleBundleLoader = () => Promise<{
  readonly default: CoreLocaleBundle;
}>;

export type NamespaceResourceBundle = Readonly<
  Record<string, string | undefined>
>;

export type NamespaceResourceLoader = () => Promise<{
  readonly default: NamespaceResourceBundle;
}>;

export type NamespaceLoaderMap = Readonly<
  Partial<Record<string, NamespaceResourceLoader>>
>;

interface ResolvedLoader<Loader> {
  readonly locale: string;
  readonly loader: Loader;
}

const TRADITIONAL_CHINESE_SUBTAGS = new Set(["tw", "hk", "mo", "hant"]);
const LOCALE_PACK_PATH_PATTERN =
  /^\.\/locales\/([^/]+)\/([^/]+)\.(?:ts|json)$/u;

const discoveredPackModules = import.meta.glob<unknown>(
  "./locales/*/*.{ts,json}",
);

const discoveredCoreLoaders = new Map<
  string,
  ResolvedLoader<CoreLocaleBundleLoader>
>();
const discoveredNamespaceLoaders = new Map<
  string,
  Map<string, ResolvedLoader<NamespaceResourceLoader>>
>();

function extractModuleDefault<T>(mod: unknown): T {
  if (typeof mod === "object" && mod !== null && "default" in mod) {
    return (mod as { readonly default: T }).default;
  }
  return mod as T;
}

for (const [modulePath, rawLoader] of Object.entries(discoveredPackModules)) {
  const match = LOCALE_PACK_PATH_PATTERN.exec(modulePath);
  if (match === null) continue;
  const locale = match[1];
  const packName = match[2];
  if (
    locale === undefined ||
    packName === undefined ||
    packName.endsWith(".test") ||
    packName.endsWith(".d")
  ) {
    continue;
  }
  const localeKey = locale.toLowerCase();
  if (packName === CORE_BUNDLE_PACK_NAME) {
    discoveredCoreLoaders.set(localeKey, {
      locale,
      loader: async () => ({
        default: extractModuleDefault<CoreLocaleBundle>(await rawLoader()),
      }),
    });
  } else {
    let byLocale = discoveredNamespaceLoaders.get(packName);
    if (byLocale === undefined) {
      byLocale = new Map();
      discoveredNamespaceLoaders.set(packName, byLocale);
    }
    byLocale.set(localeKey, {
      locale,
      loader: async () => ({
        default: extractModuleDefault<NamespaceResourceBundle>(
          await rawLoader(),
        ),
      }),
    });
  }
}

const coreLoaderOverrides = new Map<
  string,
  ResolvedLoader<CoreLocaleBundleLoader>
>();
const inflightCoreLoads = new Map<
  string,
  Promise<{ readonly locale: string; readonly bundle: CoreLocaleBundle }>
>();
const inflightNamespaceLoads = new Map<
  string,
  Promise<{
    readonly locale: string;
    readonly messages: NamespaceResourceBundle;
  }>
>();

function extractBcp47CoreSubtags(parts: readonly string[]): readonly string[] {
  const core: string[] = [];
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index];
    if (!part || part.length === 1) break;
    core.push(part);
  }
  return core;
}

export function resolveLocalePackLookupChain(
  rawLocale: string,
): readonly string[] {
  const trimmed = rawLocale.trim().replaceAll("_", "-");
  const normalized = trimmed.toLowerCase();
  if (!normalized || normalized === DEFAULT_LOCALE) {
    return [DEFAULT_LOCALE];
  }

  const parts = normalized.split("-").filter(Boolean);
  const primary = parts[0] ?? DEFAULT_LOCALE;
  const candidates: string[] = [];
  const push = (tag: string) => {
    if (tag && !candidates.includes(tag)) {
      candidates.push(tag);
    }
  };

  push(trimmed);

  if (primary === "zh") {
    const coreSubtags = extractBcp47CoreSubtags(parts);
    const isSimplified = coreSubtags.includes("hans");
    const isTraditional =
      !isSimplified &&
      coreSubtags.some((subtag) => TRADITIONAL_CHINESE_SUBTAGS.has(subtag));
    if (isTraditional) {
      push("zh-TW");
      push("zh-Hant");
    } else {
      push("zh-CN");
      push("zh-Hans");
    }
    push("zh");
  } else {
    for (let length = parts.length - 1; length >= 1; length -= 1) {
      push(parts.slice(0, length).join("-"));
    }
  }

  push(DEFAULT_LOCALE);
  return candidates;
}

export function isDefaultLocaleTag(locale: string): boolean {
  return locale.trim().toLowerCase() === DEFAULT_LOCALE;
}

export function getDiscoveredNamespaceLoaders(ns: string): NamespaceLoaderMap {
  const byLocale = discoveredNamespaceLoaders.get(ns);
  if (byLocale === undefined) return {};
  const result: Record<string, NamespaceResourceLoader> = {};
  for (const entry of byLocale.values()) {
    result[entry.locale] = entry.loader;
  }
  return result;
}

export function resolveCoreBundleLoader(
  locale: string,
): ResolvedLoader<CoreLocaleBundleLoader> | null {
  if (isDefaultLocaleTag(locale)) return null;
  for (const candidate of resolveLocalePackLookupChain(locale)) {
    const key = candidate.toLowerCase();
    if (key === DEFAULT_LOCALE) break;
    const override = coreLoaderOverrides.get(key);
    if (override !== undefined) return override;
    const discovered = discoveredCoreLoaders.get(key);
    if (discovered !== undefined) return discovered;
  }
  return null;
}

function findExplicitNamespaceLoader(
  explicitLoaders: NamespaceLoaderMap | undefined,
  candidateKey: string,
): ResolvedLoader<NamespaceResourceLoader> | null {
  if (explicitLoaders === undefined) return null;
  for (const [locale, loader] of Object.entries(explicitLoaders)) {
    if (loader !== undefined && locale.toLowerCase() === candidateKey) {
      return { locale, loader };
    }
  }
  return null;
}

export function resolveNamespacePackLoader(
  ns: string,
  locale: string,
  explicitLoaders?: NamespaceLoaderMap,
): ResolvedLoader<NamespaceResourceLoader> | null {
  if (isDefaultLocaleTag(locale)) return null;
  const discoveredByLocale = discoveredNamespaceLoaders.get(ns);
  for (const candidate of resolveLocalePackLookupChain(locale)) {
    const key = candidate.toLowerCase();
    if (key === DEFAULT_LOCALE) break;
    const explicit = findExplicitNamespaceLoader(explicitLoaders, key);
    if (explicit !== null) return explicit;
    const discovered = discoveredByLocale?.get(key);
    if (discovered !== undefined) return discovered;
  }
  return null;
}

export function fetchCoreLocaleBundle(locale: string): Promise<{
  readonly locale: string;
  readonly bundle: CoreLocaleBundle;
} | null> {
  if (isDefaultLocaleTag(locale)) {
    return Promise.resolve(null);
  }
  const resolved = resolveCoreBundleLoader(locale);
  if (resolved === null) {
    return Promise.resolve(null);
  }
  const cacheKey = resolved.locale.toLowerCase();
  const existing = inflightCoreLoads.get(cacheKey);
  if (existing !== undefined) {
    return existing;
  }
  const request = resolved.loader().then(
    (mod) => {
      inflightCoreLoads.delete(cacheKey);
      return {
        locale: resolved.locale,
        bundle: extractModuleDefault<CoreLocaleBundle>(mod),
      };
    },
    (error: unknown) => {
      inflightCoreLoads.delete(cacheKey);
      throw error;
    },
  );
  inflightCoreLoads.set(cacheKey, request);
  return request;
}

export function fetchNamespacePack(
  ns: string,
  locale: string,
  explicitLoader?: NamespaceResourceLoader,
  explicitLoaders?: NamespaceLoaderMap,
): Promise<{
  readonly locale: string;
  readonly messages: NamespaceResourceBundle;
} | null> {
  if (isDefaultLocaleTag(locale)) {
    return Promise.resolve(null);
  }
  const resolved: ResolvedLoader<NamespaceResourceLoader> | null =
    explicitLoader !== undefined
      ? { locale, loader: explicitLoader }
      : resolveNamespacePackLoader(ns, locale, explicitLoaders);
  if (resolved === null) {
    return Promise.resolve(null);
  }
  const cacheKey = `${resolved.locale.toLowerCase()}:${ns}`;
  const existing = inflightNamespaceLoads.get(cacheKey);
  if (existing !== undefined) {
    return existing;
  }
  const request = resolved.loader().then(
    (mod) => {
      inflightNamespaceLoads.delete(cacheKey);
      return {
        locale: resolved.locale,
        messages: extractModuleDefault<NamespaceResourceBundle>(mod),
      };
    },
    (error: unknown) => {
      inflightNamespaceLoads.delete(cacheKey);
      throw error;
    },
  );
  inflightNamespaceLoads.set(cacheKey, request);
  return request;
}

export function setCoreLocaleBundleLoaderOverrideForTest(
  locale: string,
  loader: CoreLocaleBundleLoader | null,
): () => void {
  const key = locale.toLowerCase();
  inflightCoreLoads.delete(key);
  if (loader === null) {
    coreLoaderOverrides.delete(key);
  } else {
    coreLoaderOverrides.set(key, { locale, loader });
  }
  return () => {
    coreLoaderOverrides.delete(key);
    inflightCoreLoads.delete(key);
  };
}

export function clearCoreLocaleBundleLoaderOverridesForTest(): void {
  coreLoaderOverrides.clear();
  inflightCoreLoads.clear();
  inflightNamespaceLoads.clear();
}
