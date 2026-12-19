import { checkBrowserUrlPolicy } from "../../shared/browserBlacklist";
import type { BrowserSpace } from "../../shared/contracts/browser";

export const DEFAULT_BROWSER_HOME_URL = "https://www.google.com";

const ABOUT_BLANK_RE = /^about:blank$/i;
const CHROME_ERROR_RE = /^chrome-error:\/\//i;

export function isBlankOrEmptyUrl(url?: string | null): boolean {
  const trimmed = url?.trim();
  return !trimmed || ABOUT_BLANK_RE.test(trimmed);
}

export function isTransientBlankOrErrorUrl(url?: string | null): boolean {
  const trimmed = url?.trim();
  return !trimmed || ABOUT_BLANK_RE.test(trimmed) || CHROME_ERROR_RE.test(trimmed);
}

export function resolveEffectiveDefaultHomeUrl(
  optsDefaultHomeUrl?: string | null,
  envDefaultHomeUrl?: string | null,
): string {
  const candidate = optsDefaultHomeUrl?.trim() || envDefaultHomeUrl?.trim();
  if (!candidate) return DEFAULT_BROWSER_HOME_URL;
  const policy = checkBrowserUrlPolicy(candidate);
  return policy.allowed ? (policy.normalizedUrl ?? candidate) : DEFAULT_BROWSER_HOME_URL;
}

export function migratePersistedSpacesHomeUrl(
  spaces: readonly BrowserSpace[],
  defaultHomeUrl: string,
): { spaces: BrowserSpace[]; migrated: boolean } {
  if (isBlankOrEmptyUrl(defaultHomeUrl)) {
    return { spaces: spaces.map((s) => ({ ...s })), migrated: false };
  }
  let migrated = false;
  const nextSpaces = spaces.map((space) => {
    if (isBlankOrEmptyUrl(space.currentUrl)) {
      migrated = true;
      return { ...space, currentUrl: defaultHomeUrl };
    }
    return { ...space };
  });
  return { spaces: nextSpaces, migrated };
}

export function resolveVisibleSpaceUrl(
  liveUrl: string | null | undefined,
  savedUrl: string | null | undefined,
  defaultHomeUrl: string,
  explicitBlankAllowed: boolean,
): string {
  const live = liveUrl?.trim() ?? "";
  const saved = savedUrl?.trim() ?? "";

  if (explicitBlankAllowed) {
    if (live && !CHROME_ERROR_RE.test(live)) return live;
    if (saved && !CHROME_ERROR_RE.test(saved)) return saved;
    return "about:blank";
  }

  if (live && !isTransientBlankOrErrorUrl(live)) return live;
  if (saved && !isTransientBlankOrErrorUrl(saved)) return saved;
  if (!isBlankOrEmptyUrl(defaultHomeUrl)) return defaultHomeUrl;
  return live || saved || defaultHomeUrl;
}

export function resolveInitialViewTargetUrl(
  savedUrl: string | null | undefined,
  defaultHomeUrl: string,
  explicitBlankAllowed: boolean,
): string {
  if (explicitBlankAllowed && isBlankOrEmptyUrl(savedUrl)) {
    return "about:blank";
  }
  return isBlankOrEmptyUrl(savedUrl) ? defaultHomeUrl : savedUrl!.trim();
}

export function shouldPersistSyncedUrl(
  nextUrl: string | null | undefined,
  explicitBlankAllowed: boolean,
): boolean {
  const next = nextUrl?.trim() ?? "";
  if (!next) return false;
  if (isTransientBlankOrErrorUrl(next)) {
    return explicitBlankAllowed && isBlankOrEmptyUrl(next);
  }
  return true;
}

export function resolveSyncedSpaceUrl(
  nextUrl: string | null | undefined,
  explicitBlankAllowed: boolean,
): { ignoreEvent: boolean; effectiveUrl?: string; clearExplicitBlank: boolean } {
  if (nextUrl && isTransientBlankOrErrorUrl(nextUrl) && !explicitBlankAllowed) {
    return { ignoreEvent: true, clearExplicitBlank: false };
  }
  const effectiveUrl = shouldPersistSyncedUrl(nextUrl, explicitBlankAllowed) ? nextUrl?.trim() : undefined;
  return {
    ignoreEvent: false,
    effectiveUrl,
    clearExplicitBlank: Boolean(effectiveUrl && !isBlankOrEmptyUrl(effectiveUrl)),
  };
}
