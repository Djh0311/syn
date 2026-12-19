// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatBackgroundWaitLabel } from "../src/kernel/agent/threadStatusProjector";
import { BackgroundWaitBanner } from "../src/renderer/widgets/ChatCore/BackgroundWaitBanner";

describe("BackgroundWaitBanner 与 formatBackgroundWaitLabel 长命令防撑爆优化", () => {
  let root: ReturnType<typeof createRoot>;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("后端优先采用 rawInput.toolSummary，并在裸多行脚本时跳过 set -e / 注释并截断到 60 字以内", () => {
    const longScript = [
      "set -e",
      "# build and publish",
      "gh release create v1.0.0 --title 'Release' --notes \"$(cat <<'EOF'",
      "## Huge release notes line 1",
      "## Huge release notes line 2",
      "EOF",
      ")\"",
      "echo done",
    ].join("\n");

    expect(
      formatBackgroundWaitLabel(longScript, { toolSummary: "Create public release and push tag" }),
    ).toBe("Create public release and push tag");

    const fromScript = formatBackgroundWaitLabel(longScript);
    expect(fromScript).not.toMatch(/^set\s+-e/);
    expect(fromScript).not.toContain("Huge release notes");
    expect(Array.from(fromScript).length).toBeLessThanOrEqual(60);
    expect(fromScript.startsWith("gh release create")).toBe(true);

    // 短标题保持原样
    expect(formatBackgroundWaitLabel("pnpm test")).toBe("pnpm test");
  });

  it("前端对超长多行脚本默认单行紧凑截断，不撑爆横幅，并支持按需点击详情展开/收起", async () => {
    const hugeMultilineCmd =
      "set -e\n" +
      "echo 'starting deployment pipeline with very long parameters and multiple flags --verbose --strict --verify-all'\n" +
      "cat <<'EOF'\n" +
      "line 1 of huge heredoc body\n".repeat(20) +
      "EOF";

    await act(async () => {
      root.render(
        <BackgroundWaitBanner
          backgroundWaiting
          backgroundWait={{
            waiting: true,
            count: 1,
            primaryLabel: hugeMultilineCmd,
            cancellable: true,
            tasks: [{ id: "command:1", kind: "command", label: hugeMultilineCmd, cancellable: true }],
          }}
          canInterrupt
          onStop={() => {}}
        />,
      );
    });

    const banner = container.querySelector('[data-testid="thread-background-waiting"]')!;
    const labelEl = banner.querySelector('[data-testid="thread-background-waiting-label"]')!;
    expect(labelEl.className).toContain("truncate");
    expect(Array.from(labelEl.textContent ?? "").length).toBeLessThanOrEqual(72);
    expect(labelEl.textContent).not.toContain("line 1 of huge heredoc body");
    expect(banner.querySelector('[data-testid="thread-background-waiting-details"]')).toBeNull();

    // 点击「详情」展开，点击「收起」还原
    const toggleBtn = banner.querySelector('[data-testid="thread-background-waiting-toggle"]') as HTMLButtonElement;
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn.textContent).toContain("详情");

    await act(async () => {
      toggleBtn.click();
    });
    const details = banner.querySelector('[data-testid="thread-background-waiting-details"]');
    expect(details).not.toBeNull();
    expect(details!.textContent).toContain("starting deployment pipeline");
    expect(toggleBtn.textContent).toContain("收起");

    await act(async () => {
      toggleBtn.click();
    });
    expect(banner.querySelector('[data-testid="thread-background-waiting-details"]')).toBeNull();
  });
});
