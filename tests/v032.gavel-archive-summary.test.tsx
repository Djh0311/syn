// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatThreadGavelSummary,
  type ThreadSummaryLookup,
} from "../src/kernel/modules/gavelSummaries";
import { GavelCard } from "../src/renderer/widgets/GavelModal";
import type { GavelTicket } from "../src/shared/protocol";
import { useWorkbench } from "../src/renderer/store/workbenchStore";

function createMockLookup(
  threads: Record<string, { title?: string | null; projectId?: string | null }>,
  projects: Record<string, { name?: string | null }>,
): ThreadSummaryLookup {
  return {
    thread(id: string) {
      const row = threads[id];
      if (!row) throw new Error(`Thread not found: ${id}`);
      return row;
    },
    project(id: string) {
      const row = projects[id];
      if (!row) throw new Error(`Project not found: ${id}`);
      return row;
    },
  };
}

describe("formatThreadGavelSummary", () => {
  const db = createMockLookup(
    {
      "t-normal": { title: "修复 Windows 高清字体模糊", projectId: "p-syn" },
      "t-orphan": { title: "孤立项目下的排查记录", projectId: "p-missing" },
      "t-long": {
        title:
          "这是一段非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常长的对话标题用于验证自动截断逻辑是否生效",
        projectId: "p-syn",
      },
      "t-whitespace": { title: "  排查\n  网关   断流问题  ", projectId: "p-syn" },
      "t-blank": { title: "   ", projectId: "p-syn" },
    },
    {
      "p-syn": { name: "syn-v2" },
    },
  );

  it("formats archive summary with exact thread title and project name", () => {
    expect(formatThreadGavelSummary(db, "archive", "t-normal")).toBe(
      "归档对话「修复 Windows 高清字体模糊」（项目：syn-v2）",
    );
  });

  it("omits project suffix when project lookup fails", () => {
    expect(formatThreadGavelSummary(db, "archive", "t-orphan")).toBe(
      "归档对话「孤立项目下的排查记录」",
    );
    expect(formatThreadGavelSummary(db, "delete", "t-orphan")).toBe(
      "永久删除对话「孤立项目下的排查记录」",
    );
  });

  it("formats delete and discard_worktree summaries clearly", () => {
    expect(formatThreadGavelSummary(db, "delete", "t-normal")).toBe(
      "永久删除对话「修复 Windows 高清字体模糊」（项目：syn-v2）",
    );
    expect(formatThreadGavelSummary(db, "discard_worktree", "t-normal")).toBe(
      "丢弃对话「修复 Windows 高清字体模糊」的未合并工作副本",
    );
  });

  it("truncates overly long titles cleanly and collapses whitespace", () => {
    const summary = formatThreadGavelSummary(db, "archive", "t-long");
    const match = summary.match(/^归档对话「(.+)」（项目：syn-v2）$/);
    expect(match).not.toBeNull();
    expect(Array.from(match![1]).length).toBeLessThanOrEqual(60);
    expect(match![1].endsWith("…")).toBe(true);

    expect(formatThreadGavelSummary(db, "archive", "t-whitespace")).toBe(
      "归档对话「排查 网关 断流问题」（项目：syn-v2）",
    );
  });

  it("falls back gracefully for missing threads, blank titles, or invalid threadId", () => {
    expect(
      formatThreadGavelSummary(db, "archive", "12345678-90ab-cdef-1234-567890abcdef"),
    ).toBe("归档对话（12345678）");
    expect(
      formatThreadGavelSummary(db, "delete", "12345678-90ab-cdef-1234-567890abcdef"),
    ).toBe("永久删除对话（12345678）");
    expect(
      formatThreadGavelSummary(db, "discard_worktree", "12345678-90ab-cdef-1234-567890abcdef"),
    ).toBe("丢弃对话（12345678）的未合并工作副本");

    expect(formatThreadGavelSummary(db, "archive", "t-blank")).toBe("归档对话（t-blank）");
    expect(formatThreadGavelSummary(db, "archive", undefined)).toBe("归档对话");
    expect(formatThreadGavelSummary(db, "delete", 42)).toBe("永久删除对话");
    expect(formatThreadGavelSummary(db, "discard_worktree", null)).toBe("丢弃工作副本");
  });
});

describe("GavelCard archive_item clarity", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    useWorkbench.setState({ nodes: {} });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("renders archive_item ticket with thread title, project name, calm tag and consequence", async () => {
    const db = createMockLookup(
      { "t-1": { title: "梳理发版清单", projectId: "p-1" } },
      { "p-1": { name: "syn-v2" } },
    );
    const now = Date.now();
    const ticket: GavelTicket = {
      id: "g-archive-1",
      capabilityId: "update_thread",
      category: "archive_item",
      caller: "mcp",
      argsDigest: "digest-archive",
      summary: formatThreadGavelSummary(db, "archive", "t-1"),
      argsPreview: '{"threadId":"t-1","archived":true}',
      createdAt: now,
      expiresAt: now + 120_000,
      status: "pending",
    };

    await act(async () => {
      root.render(h(GavelCard, { nodeId: "local", label: "本机", ticket, now }));
    });

    const text = host.textContent ?? "";
    expect(host.querySelector("h3")?.textContent).toBe("归档对话「梳理发版清单」（项目：syn-v2）");
    expect(text).toContain("归档对话");
    expect(text).not.toContain("高危确认");
    expect(
      host.querySelector('[data-testid="gavel-plain-consequence"]')?.textContent,
    ).toBe("归档后该对话会从左侧活跃列表移入「已归档」，随时可查看或恢复。");
    expect(text).not.toContain("这项操作影响较大且不可轻易撤销");
    expect(text).toContain("由外部工具（MCP）发起");
  });
});
