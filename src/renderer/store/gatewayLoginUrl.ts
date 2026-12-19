// Keep aligned with the device/OAuth login URLs captured by the gateway backend.
// Only official HTTPS origins are ever opened externally; credentials, javascript:
// and plain HTTP are rejected even when the backend is compromised or stale.
const officialLoginHosts: readonly { host: string; prefix: string }[] = [
  { host: "github.com", prefix: "/login/device" },
  { host: "microsoft.com", prefix: "/devicelogin" },
  { host: "accounts.google.com", prefix: "/o/oauth2/" },
  { host: "auth.openai.com", prefix: "/" },
  { host: "cursor.com", prefix: "/loginDeepControl" },
  { host: "www.cursor.com", prefix: "/loginDeepControl" },
  { host: "auth.workos.com", prefix: "/" },
  { host: "api.workos.com", prefix: "/" },
  { host: "device.workos.com", prefix: "/" },
  { host: "app.factory.ai", prefix: "/" },
  { host: "auth.factory.ai", prefix: "/" },
  { host: "factory.ai", prefix: "/" },
  { host: "app.devin.ai", prefix: "/" },
  { host: "auth.devin.ai", prefix: "/" },
  { host: "app.warp.dev", prefix: "/" },
  { host: "auth.warp.dev", prefix: "/" },
];

export function safeLoginUrl(raw?: string) {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
    const host = url.hostname.toLowerCase();
    if ((host === "github.com" || host === "microsoft.com") && url.search) return undefined;
    return officialLoginHosts.some(({ host: allowed, prefix }) => host === allowed && url.pathname.startsWith(prefix))
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}
