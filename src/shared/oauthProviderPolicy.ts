const codex = {
  callbackPath: "/auth/callback",
  hostLabel: "localhost",
  defaultPort: 1455,
  strictPort: true,
} as const;

const antigravity = {
  callbackPath: "/oauth2callback",
  hostLabel: "127.0.0.1",
  defaultPort: 0,
  strictPort: false,
} as const;

export function resolveOAuthLoopbackPolicy(provider?: string) {
  switch (provider?.trim().toLowerCase()) {
    case "codex": return codex;
    case "agy":
    case "antigravity":
    default: return antigravity;
  }
}

export function formatStrictOAuthPortBusyMessage(port: number, provider?: string): string {
  const name = provider?.trim().toLowerCase() === "codex" ? "Codex" : provider?.trim() || "OAuth";
  const example = name === "Codex" ? "（例如终端里运行的 codex login）" : "";
  return `${name} 登录需要的本地回调端口 ${port} 已被占用（无法使用随机端口）。请关闭占用该端口的程序${example}后重试。`;
}
