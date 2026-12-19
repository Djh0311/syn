import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { startKernel } from "../src/kernel/server";
import { SessionHistoryStore } from "../src/kernel/sessionHistoryStore";
import { readProjectFileDiff } from "../src/kernel/filePreview";
import { FileDiffResponseSchema, parseUnifiedDiff, formatFileLineReference } from "../src/shared/fileDiff";
import { buildCleanTranscriptMarkdown, cleanMarkdownText } from "../src/renderer/store/cleanMarkdown";
import {
  extractEffortLevel,
  shouldWarnAgyEffortCacheLoss,
} from "../src/renderer/store/agyEffortHint";
import type { TranscriptItem } from "../src/shared/protocol";

function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("v026 Stage 5a UX features — kernel, diff & pure helpers (5a-1, 5a-3, 5a-4)", () => {
  test("5a-1: SessionHistoryStore indexes per-item itemIds and returns matchedItemId for an old-page message", async () => {
    const dataDir = makeTempDir("v026-5a1-hist-");
    const threadsDir = path.join(dataDir, "threads");
    fs.mkdirSync(threadsDir, { recursive: true });

    const lines: string[] = [];
    for (let i = 1; i <= 50; i++) {
      lines.push(
        JSON.stringify({
          itemId: `item-${String(i).padStart(3, "0")}`,
          type: i % 2 === 1 ? "user" : "assistant",
          threadId: "thread-oldpage",
          text:
            i === 3
              ? "这是只出现在最早分页的唯一原话：玄武岩断层校准锚点 ALPHA-7721。"
              : `普通历史对话消息第 ${i} 条，用于填充多页滚动历史记录。`,
          createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
        }),
      );
    }
    fs.writeFileSync(path.join(threadsDir, "thread-oldpage.jsonl"), lines.join("\n") + "\n", "utf8");

    const store = new SessionHistoryStore(dataDir, [{ source: "syn", path: threadsDir }]);
    const scanRes = await store.scan();
    expect(scanRes.files).toBe(1);

    const searchRes = store.search("玄武岩断层校准锚点");
    expect(searchRes.items).toHaveLength(1);
    const hit = searchRes.items[0];
    expect(hit.sessionId).toBe("thread-oldpage");
    expect(hit.matchedItemId).toBe("item-003");
    expect(hit.preview).toContain("玄武岩断层校准锚点 ALPHA-7721");
    expect(hit.body).toBe("");
    // Internal entries array must not leak into search results
    expect("entries" in hit).toBe(false);
  });

  test("5a-3: parseUnifiedDiff, formatFileLineReference, readProjectFileDiff (git diff + traversal guards), and buildCleanTranscriptMarkdown", async () => {
    const sampleDiff = [
      "diff --git a/src/demo.ts b/src/demo.ts",
      "--- a/src/demo.ts",
      "+++ b/src/demo.ts",
      "@@ -40,4 +40,5 @@ export function demo() {",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 20;",
      "+const c = 30;",
      " return a + b;",
    ].join("\n");

    const parsed = parseUnifiedDiff(sampleDiff);
    const added = parsed.filter((l) => l.kind === "add");
    expect(added).toHaveLength(2);
    expect(added[0].newLine).toBe(41);
    expect(added[1].newLine).toBe(42);
    expect(added[1].text).toBe("const c = 30;");
    expect(formatFileLineReference("src/demo.ts", 42)).toBe("@src/demo.ts#L42");
    expect(formatFileLineReference("docs/my note.md", 7)).toBe('@"docs/my note.md"#L7');

    // MF-3 regression: deleted `---` Markdown rule and added `+++count;` inside hunk MUST NOT drift line numbers or fail Zod schema!
    const trickyDiff = [
      "diff --git a/doc.md b/doc.md",
      "--- a/doc.md",
      "+++ b/doc.md",
      "@@ -40,4 +40,3 @@",
      " before",
      "----",
      " target_line_41",
      "+target_line_42",
    ].join("\n");
    const trickyLines = parseUnifiedDiff(trickyDiff);
    expect(trickyLines.find((l) => l.text === "---")?.kind).toBe("del");
    expect(trickyLines.find((l) => l.text === "target_line_41")?.newLine).toBe(41);
    expect(trickyLines.find((l) => l.text === "target_line_42")?.newLine).toBe(42);

    const untrackedPlusPlus = [
      "--- /dev/null",
      "+++ b/counter.ts",
      "@@ -0,0 +1,2 @@",
      "+++count;",
      "+return count;",
    ].join("\n");
    const ppLines = parseUnifiedDiff(untrackedPlusPlus);
    expect(ppLines.find((l) => l.text === "++count;")?.kind).toBe("add");
    expect(ppLines.find((l) => l.text === "++count;")?.newLine).toBe(1);
    expect(() =>
      FileDiffResponseSchema.parse({
        relPath: "counter.ts",
        isGitRepo: true,
        hasDiff: true,
        unifiedDiff: untrackedPlusPlus,
        lines: ppLines,
        truncated: false,
      }),
    ).not.toThrow();

    // Test readProjectFileDiff in a real isolated temp git repo
    const repo = makeTempDir("v026-5a3-git-");
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@local.invalid"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    const filePath = path.join(repo, "src", "app.ts");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "line1\nline2\nline3\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(filePath, "line1\nline2-updated\nline3\nline4-added\n", "utf8");

    const diffRes = await readProjectFileDiff(repo, "src/app.ts");
    expect(diffRes.isGitRepo).toBe(true);
    expect(diffRes.hasDiff).toBe(true);
    expect(diffRes.relPath).toBe("src/app.ts");
    expect(diffRes.lines.some((l) => l.kind === "add" && l.newLine === 2 && l.text === "line2-updated")).toBe(true);
    expect(diffRes.lines.some((l) => l.kind === "add" && l.newLine === 4 && l.text === "line4-added")).toBe(true);

    // Path traversal MUST be rejected with 403
    expect(() => readProjectFileDiff(repo, "../outside.txt")).toThrow(/Outside project/);

    // Clean Markdown export strips <think>, AGY retry banners, tool calls, and system errors
    const items: TranscriptItem[] = [
      {
        itemId: "u1",
        threadId: "t1",
        type: "user",
        text: "帮我写个防抖函数",
        createdAt: "2026-12-05T00:00:00Z",
      },
      {
        itemId: "tc1",
        threadId: "t1",
        type: "tool_call",
        toolCallId: "c1",
        title: "read_file",
        status: "completed",
        createdAt: "2026-12-05T00:00:01Z",
      },
      {
        itemId: "a1",
        threadId: "t1",
        type: "assistant",
        text: "⚠️ 正在重试 1/3\n\n<think>内部推理草稿不应出现在净版 Markdown</think>\n这里是一个防抖函数：\n\n```ts\nexport const debounce = (fn: () => void) => fn;\n```",
        status: "completed",
        createdAt: "2026-12-05T00:00:02Z",
      },
      {
        itemId: "e1",
        threadId: "t1",
        type: "system_error",
        message: "瞬时网络抖动",
        createdAt: "2026-12-05T00:00:03Z",
      },
    ];
    const md = buildCleanTranscriptMarkdown(items, { title: "防抖实现", agy: true });
    expect(md).toContain("# 防抖实现");
    expect(md).toContain("## 用户\n\n帮我写个防抖函数");
    expect(md).toContain("```ts\nexport const debounce = (fn: () => void) => fn;\n```");
    expect(md).not.toContain("内部推理草稿");
    expect(md).not.toContain("正在重试");
    expect(md).not.toContain("read_file");
    expect(md).not.toContain("瞬时网络抖动");
    expect(md).not.toContain("2026-12-05T");
    expect(cleanMarkdownText("<think>secret</think>\n正文\u200B")).toBe("正文");

    // MF-5 regression: inline `<think>` and fenced code blocks containing `<think>` or triple newlines are preserved byte-for-byte;
    // user prompts with literal `<think>` are NEVER truncated!
    const codeProtected = cleanMarkdownText(
      "说明：去 `<think>` 标签后保留下文。\n\n```ts\nconst tag = '<think>';\n\n\nconst keep = 1;\n```\n\n尾部正文完整保留。",
    );
    expect(codeProtected).toContain("去 `<think>` 标签后保留下文");
    expect(codeProtected).toContain("const tag = '<think>';\n\n\nconst keep = 1;");
    expect(codeProtected).toContain("尾部正文完整保留。");
    const userThinkMd = buildCleanTranscriptMarkdown([
      { itemId: "u2", threadId: "t1", type: "user", text: "为什么输出里有 <think> 标签没闭合？", createdAt: "2026-12-05T00:00:00Z" },
    ]);
    expect(userThinkMd).toContain("为什么输出里有 <think> 标签没闭合？");
  });

  test("5a-4: shouldWarnAgyEffortCacheLoss triggers ONLY on mid-session AGY effort changes", () => {
    expect(extractEffortLevel("gemini-4-neon-high")).toBe("high");
    expect(extractEffortLevel("claude-opus[medium]")).toBe("medium");
    expect(extractEffortLevel("low")).toBe("low");

    // Active AGY session switching high -> low => WARN (lightweight toast, no confirm)
    expect(
      shouldWarnAgyEffortCacheLoss({
        entryId: "agy",
        hasActiveSession: true,
        prevEffort: "gemini-4-neon-high",
        nextEffort: "gemini-4-neon-low",
      }),
    ).toBe(true);
    expect(
      shouldWarnAgyEffortCacheLoss({
        entryId: "antigravity",
        hasActiveSession: true,
        prevEffort: "high",
        nextEffort: "medium",
      }),
    ).toBe(true);

    // Same effort => NO warning
    expect(
      shouldWarnAgyEffortCacheLoss({
        entryId: "agy",
        hasActiveSession: true,
        prevEffort: "high",
        nextEffort: "high",
      }),
    ).toBe(false);

    // Brand-new empty session (not mid-session) => NO warning
    expect(
      shouldWarnAgyEffortCacheLoss({
        entryId: "agy",
        hasActiveSession: false,
        prevEffort: "high",
        nextEffort: "low",
      }),
    ).toBe(false);

    // Other entries (codex / devin / lenny) => NO warning
    expect(
      shouldWarnAgyEffortCacheLoss({
        entryId: "codex",
        hasActiveSession: true,
        prevEffort: "high",
        nextEffort: "low",
      }),
    ).toBe(false);
  });

  test("5a HTTP E2E: real isolated kernel serves /api/projects/:id/files/diff and /api/session-history matchedItemId", async () => {
    const dataDir = makeTempDir("v026-5a-kernel-");
    const repo = makeTempDir("v026-5a-repo-");
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@local.invalid"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "hello.ts"), "const x = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "hello.ts"), "const x = 1;\nconst y = 42;\n", "utf8");

    const threadsDir = path.join(dataDir, "threads");
    fs.mkdirSync(threadsDir, { recursive: true });
    fs.writeFileSync(
      path.join(threadsDir, "t-old-http.jsonl"),
      [
        JSON.stringify({ itemId: "old-hit-1", type: "user", threadId: "t-old-http", text: "稀有锚点词 ZIRCON-9041", createdAt: "2026-12-01T00:00:00Z" }),
        JSON.stringify({ itemId: "new-2", type: "assistant", threadId: "t-old-http", text: "普通回复", createdAt: "2026-12-01T00:01:00Z" }),
      ].join("\n") + "\n",
      "utf8",
    );

    const token = "stage5a-test-token";
    const prevProbe = process.env.SYN_V2_DISABLE_AUTO_PROBE;
    process.env.SYN_V2_DISABLE_AUTO_PROBE = "1";
    const kernel = await startKernel({
      dataDir,
      port: 0,
      authToken: token,
      disableAutoMagpie: true,
      entries: [],
    });
    onTestFinished(async () => {
      if (prevProbe === undefined) delete process.env.SYN_V2_DISABLE_AUTO_PROBE;
      else process.env.SYN_V2_DISABLE_AUTO_PROBE = prevProbe;
      await kernel.dispose();
    });

    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    // 1. Removed /api/voice/* endpoints must return 404 (F-093)
    const removedVoiceStatus = await fetch(`${kernel.baseUrl}/api/voice/status`, { headers });
    expect(removedVoiceStatus.status).toBe(404);
    const removedVoiceTranscribe = await fetch(`${kernel.baseUrl}/api/voice/transcribe`, {
      method: "POST",
      headers,
      body: JSON.stringify({ audioBase64: Buffer.from("abc").toString("base64"), mimeType: "audio/webm" }),
    });
    expect(removedVoiceTranscribe.status).toBe(404);
    const modulesAfter = await fetch(`${kernel.baseUrl}/api/modules`, { headers }).then((r) => r.json());
    const coreMod = (modulesAfter as { id: string; status: string }[]).find((m) => m.id === "core");
    expect(coreMod?.status).toBe("healthy");
    const ticketRes = await fetch(`${kernel.baseUrl}/api/ws-ticket`, { method: "POST", headers });
    expect(ticketRes.status).toBe(200);

    // 3. Create project & query /api/projects/:id/files/diff
    const projRes = await fetch(`${kernel.baseUrl}/api/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "stage5a-demo", cwd: repo }),
    }).then((r) => r.json());
    const diffRes = await fetch(
      `${kernel.baseUrl}/api/projects/${encodeURIComponent(projRes.projectId)}/files/diff?path=hello.ts`,
      { headers },
    ).then((r) => r.json());
    expect(diffRes.hasDiff).toBe(true);
    expect(diffRes.lines.some((l: { kind: string; newLine: number | null; text: string }) => l.kind === "add" && l.newLine === 2 && l.text === "const y = 42;")).toBe(true);

    // Traversal blocked on /files/diff
    const badDiff = await fetch(
      `${kernel.baseUrl}/api/projects/${encodeURIComponent(projRes.projectId)}/files/diff?path=../etc/passwd`,
      { headers },
    );
    expect(badDiff.status).toBe(403);

    // 4. Scan & query /api/session-history -> returns matchedItemId
    const scanHttp = await fetch(`${kernel.baseUrl}/api/session-history/scan`, { method: "POST", headers });
    expect(scanHttp.status).toBe(200);
    const histRes = await fetch(`${kernel.baseUrl}/api/session-history?q=${encodeURIComponent("ZIRCON-9041")}`, {
      headers,
    }).then((r) => r.json());
    expect(histRes.items).toHaveLength(1);
    expect(histRes.items[0].matchedItemId).toBe("old-hit-1");
  });
});
