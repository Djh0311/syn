export function decodePercentRuns(text: string): string {
  for (let pass = 0; pass < 2; pass++) {
    const decoded = text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        // Preserve non-UTF-8 percent sequences (e.g., 100%2580_report.md -> 100%80_report.md) instead of truncating.
        return run;
      }
    });
    if (decoded === text) break;
    text = decoded;
  }
  return text;
}

const USER_PATH_HINT_RE =
  /(?:\/|%2f)(?:home|(?:u|%55|%75)sers)(?:\/|%2f)|[a-z]:(?:[\\/]|%5c|%2f)(?:u|%55|%75)sers(?:[\\/]|%5c|%2f)/i;

export function stripUserPath(text: string): string {
  if (!USER_PATH_HINT_RE.test(text)) {
    return text;
  }
  return decodePercentRuns(text).replace(/(\/(?:home|users)\/|[a-z]:[\\/]users[\\/])[^\\/\r\n"'<>]+/gi, "$1<user>");
}
