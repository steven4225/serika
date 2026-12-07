export const RENDERER_URL_ARG_PREFIX = "--serika-renderer-url=";

export function rendererUrlArgument(allowedRendererUrl: string): string {
  return `${RENDERER_URL_ARG_PREFIX}${allowedRendererUrl}`;
}

export function rendererUrlFromArgv(argv: readonly string[]): string | null {
  const matches: string[] = [];
  for (const entry of argv) {
    if (typeof entry === "string" && entry.startsWith(RENDERER_URL_ARG_PREFIX)) {
      matches.push(entry.slice(RENDERER_URL_ARG_PREFIX.length));
    }
  }
  if (matches.length !== 1 || !matches[0]) return null;
  return matches[0];
}

export function isAllowedRendererUrl(candidateUrl: string, allowedRendererUrl: string): boolean {
  if (typeof candidateUrl !== "string" || typeof allowedRendererUrl !== "string") return false;
  if (!candidateUrl || !allowedRendererUrl) return false;
  let candidate: URL;
  let allowed: URL;
  try {
    candidate = new URL(candidateUrl);
    allowed = new URL(allowedRendererUrl);
  } catch {
    return false;
  }
  if (candidate.username || candidate.password || allowed.username || allowed.password) return false;
  if (allowed.protocol === "http:" || allowed.protocol === "https:") {
    if (!allowed.host || allowed.origin === "null") return false;
    return candidate.protocol === allowed.protocol && candidate.origin === allowed.origin;
  }
  if (allowed.protocol === "file:") {
    // All file:// URLs share a "null" RFC 6454 origin; match the exact local bundle HTML path.
    if (allowed.host !== "" || !allowed.pathname || allowed.pathname === "/" || allowed.pathname.endsWith("/")) {
      return false;
    }
    return candidate.protocol === "file:" && candidate.host === "" && candidate.pathname === allowed.pathname;
  }
  return false;
}

export function exposeInAuthorizedRenderer(options: {
  currentUrl: string;
  argv: readonly string[];
  isTopFrame: boolean;
  expose: () => void;
}): boolean {
  if (!options.isTopFrame) return false;
  const allowedRendererUrl = rendererUrlFromArgv(options.argv);
  if (allowedRendererUrl === null || !isAllowedRendererUrl(options.currentUrl, allowedRendererUrl)) {
    return false;
  }
  options.expose();
  return true;
}
