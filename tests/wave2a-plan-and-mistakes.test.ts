import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HarnessTaskPacketDetailSchema,
  HarnessTaskPacketSummarySchema,
  MistakeEntrySchema,
  ProjectHarnessPlanResolutionSchema,
  ProjectIdeaItemSchema,
  ProjectTodoItemSchema,
} from "../src/shared/contracts/projectHarnessPlan";
import {
  listHarnessTaskPackets,
  parseMistakesByDate,
  parseProjectIdeaBox,
  parseProjectTodoList,
  readHarnessTaskPacket,
  resolveProjectHarnessPlan,
} from "../src/kernel/harness/projectPlanReader";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relPath: string, content: string): string {
  const fullPath = path.join(root, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
  return fullPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 2A · A1 项目计划定位（5 种核心场景）", () => {
  it("场景 ① 空任务目录（leaves/ 为空）仍能沿 plan.md + #anchor 找回唯一总纲、待办、想法箱与错题本", () => {
    const projDir = createTempDir("wave2a-plan-empty-leaves-");
    fs.mkdirSync(path.join(projDir, "docs", "harness", "leaves"), { recursive: true });

    writeFile(
      projDir,
      "docs/harness/plan.md",
      [
        "# Project Alpha Harness Plan",
        "",
        "## 当前入口",
        "",
        "**接手只看 [总纲 §05 · 第二波主线](next/master-roadmap.md#phase2)**。",
        "",
        "## 待办清单",
        "",
        "- [在做] [等你定] 收口原话与想法箱读取 [decisionId:dec-alpha-01] ｜ 出处：[总纲 A](next/master-roadmap.md#phase2) ｜ 2026-12-16",
        "- [待办] 验证空任务目录读取 ｜ 出处：[验收单](stages/stage-wave2.md) ｜ 2026-12-16",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/next/master-roadmap.md",
      [
        "# Project Alpha 全景总纲",
        "",
        "<a id=\"phase1\"></a>",
        "## 第一波 · 基础骨架",
        "",
        "第一波已完成基线交付。",
        "",
        "<a id=\"phase2\"></a>",
        "## 第二波 · 原话不漏与计划定位",
        "",
        "本波核心范围：空任务目录定位主计划、命令行原话不漏、想法箱独立落盘与错题本日期排序。",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/ideas.md",
      [
        "# 想法箱",
        "",
        "- [2026-12-16] [本人] [来源:原话] 后续给项目面板补齐一键回跳出处 ｜ 出处：[总纲](next/master-roadmap.md#phase2)",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/MISTAKES.md",
      [
        "# 错题本",
        "",
        "## 2026-12-16 · 锚点定位不可回退到修改时间",
        "- 严禁用文件 mtime 猜测当前阶段。",
        "",
      ].join("\n"),
    );

    const resolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projDir));
    expect(resolved.status).toBe("ok");
    expect(resolved.entryPlanRelPath).toBe("docs/harness/plan.md");
    expect(resolved.activeLeaves).toEqual([]);
    expect(resolved.conflicts).toEqual([]);
    expect(resolved.masterPlan).not.toBeNull();
    expect(resolved.masterPlan?.relPath).toBe("docs/harness/next/master-roadmap.md");
    expect(resolved.masterPlan?.anchor).toBe("phase2");
    expect(resolved.masterPlan?.sectionHeading ?? resolved.masterPlan?.title).toContain("第二波");
    expect(resolved.masterPlan?.scopeSummary).toContain("空任务目录定位主计划");
    expect(resolved.currentStage).toBeTruthy();
    expect(resolved.todos).toHaveLength(2);
    expect(resolved.ideas).toHaveLength(1);
    expect(resolved.recentMistakes).toHaveLength(1);
    expect(resolved.recentMistakes[0]?.date).toBe("2026-12-16");
  });

  it("场景 ②a 同名阶段带明确不同 #anchor 时精准命中目标锚点，不混淆同名旧段", () => {
    const projDir = createTempDir("wave2a-plan-anchor-disambig-");
    fs.mkdirSync(path.join(projDir, "docs", "harness", "leaves"), { recursive: true });

    writeFile(
      projDir,
      "docs/harness/plan.md",
      [
        "# Project Alpha Plan",
        "",
        "**接手只看 [第二阶段（新版）](next/roadmap.md#stage-two-v2)**。",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/next/roadmap.md",
      [
        "# Roadmap",
        "",
        "<a id=\"stage-two-v1\"></a>",
        "## 第二阶段",
        "",
        "旧版废弃范围：仅保留历史参考，不可当成现役目标。",
        "",
        "<a id=\"stage-two-v2\"></a>",
        "## 第二阶段",
        "",
        "现役目标范围：统一计划入口与原话来源追踪。",
        "",
      ].join("\n"),
    );

    const resolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projDir));
    expect(resolved.status).toBe("ok");
    expect(resolved.conflicts).toEqual([]);
    expect(resolved.masterPlan?.relPath).toBe("docs/harness/next/roadmap.md");
    expect(resolved.masterPlan?.anchor).toBe("stage-two-v2");
    expect(resolved.masterPlan?.scopeSummary).toContain("现役目标范围");
    expect(resolved.masterPlan?.scopeSummary).not.toContain("旧版废弃范围");
  });

  it("场景 ②b 重复 #anchor 时显式返回 needs_check 与 duplicate_anchor 冲突", () => {
    const projDir = createTempDir("wave2a-plan-dup-anchor-");

    writeFile(
      projDir,
      "docs/harness/plan.md",
      [
        "# Project Alpha Plan",
        "",
        "**接手只看 [第二波](next/roadmap.md#phase2)**。",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/next/roadmap.md",
      [
        "# Roadmap",
        "",
        "<a id=\"phase2\"></a>",
        "## 第二波（旧稿）",
        "旧范围。",
        "",
        "<a id=\"phase2\"></a>",
        "## 第二波（新稿）",
        "新范围。",
        "",
      ].join("\n"),
    );

    const resolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projDir));
    expect(resolved.status).toBe("needs_check");
    expect(resolved.conflicts.some((c) => c.code === "duplicate_anchor")).toBe(true);
    expect(resolved.conflicts.flatMap((c) => c.sources).some((s) => s.includes("roadmap.md"))).toBe(true);
  });

  it("场景 ②c 无锚点同名竞争阶段时显式返回 needs_check 与 ambiguous_stage 冲突", () => {
    const projDir = createTempDir("wave2a-plan-ambiguous-stage-");

    writeFile(
      projDir,
      "docs/harness/plan.md",
      [
        "# Project Alpha Plan",
        "",
        "当前阶段：第二波",
        "",
        "**接手只看 [总纲](next/roadmap.md)**。",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/next/roadmap.md",
      [
        "# Roadmap",
        "",
        "## 第二波",
        "候选方案 A：先做本地存储。",
        "",
        "## 第二波",
        "候选方案 B：先做远端同步。",
        "",
      ].join("\n"),
    );

    const resolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projDir));
    expect(resolved.status).toBe("needs_check");
    expect(resolved.conflicts.some((c) => c.code === "ambiguous_stage")).toBe(true);
  });

  it("场景 ③ 旧文档刚被修改（mtime 设为最新）时，依然只认 plan.md 指向的唯一总纲，不被 mtime 误导", () => {
    const projDir = createTempDir("wave2a-plan-mtime-immunity-");
    fs.mkdirSync(path.join(projDir, "docs", "harness", "leaves"), { recursive: true });

    const entryPath = writeFile(
      projDir,
      "docs/harness/plan.md",
      [
        "# Project Alpha Plan",
        "",
        "**接手只看 [唯一总纲 · 第二波](next/current-master.md#wave2)**。",
        "",
      ].join("\n"),
    );

    const masterPath = writeFile(
      projDir,
      "docs/harness/next/current-master.md",
      [
        "# 唯一总纲",
        "",
        "<a id=\"wave2\"></a>",
        "## 第二波 · 正式执行范围",
        "",
        "真正现役计划：以 plan.md 显式链接为准。",
        "",
      ].join("\n"),
    );

    const staleStagePath = writeFile(
      projDir,
      "docs/harness/stages/legacy-phase1.md",
      [
        "# 第一阶段（旧文档）",
        "",
        "## 当前阶段",
        "刚刚顺手补了一行错别字的旧历史文档。",
        "",
      ].join("\n"),
    );

    const stalePlanPath = writeFile(
      projDir,
      "docs/harness/next/legacy-master.md",
      [
        "# 旧总纲（已归档）",
        "",
        "## 第一阶段",
        "旧总纲刚刚被编辑器碰过 mtime。",
        "",
      ].join("\n"),
    );

    // 将唯一总纲和 plan.md 的 mtime 调旧，将两份旧文档 mtime 调到未来最新时间
    const pastSec = Math.floor(Date.now() / 1000) - 7 * 86400;
    const futureSec = Math.floor(Date.now() / 1000) + 86400;
    fs.utimesSync(entryPath, pastSec, pastSec);
    fs.utimesSync(masterPath, pastSec, pastSec);
    fs.utimesSync(staleStagePath, futureSec, futureSec);
    fs.utimesSync(stalePlanPath, futureSec, futureSec);

    const resolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projDir));
    expect(resolved.status).toBe("ok");
    expect(resolved.masterPlan?.relPath).toBe("docs/harness/next/current-master.md");
    expect(resolved.masterPlan?.anchor).toBe("wave2");
    expect(resolved.masterPlan?.scopeSummary).toContain("真正现役计划");
    expect(resolved.masterPlan?.scopeSummary).not.toContain("旧总纲");
    expect(resolved.masterPlan?.scopeSummary).not.toContain("旧历史文档");
  });

  it("场景 ④a leaves/ 中两张并行任务卡指向互斥阶段时返回 needs_check 并列出冲突来源文件", () => {
    const projDir = createTempDir("wave2a-plan-parallel-leaves-");

    writeFile(
      projDir,
      "docs/harness/plan.md",
      [
        "# Project Alpha Plan",
        "",
        "**接手只看 [总纲 · 第二波](next/master.md#wave2)**。",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/next/master.md",
      [
        "# 总纲",
        "",
        "<a id=\"wave2\"></a>",
        "## 第二波",
        "总纲主入口。",
        "",
        "<a id=\"wave2-a\"></a>",
        "### 主线 A",
        "原话与计划。",
        "",
        "<a id=\"wave2-b\"></a>",
        "### 主线 B",
        "面板与验收。",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/leaves/session-a.md",
      [
        "# 任务卡 A",
        "",
        "- 所属总纲：[主线 A](../next/master.md#wave2-a)",
        "- 当前阶段：wave2-a",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/leaves/session-b.md",
      [
        "# 任务卡 B",
        "",
        "- 所属总纲：[主线 B](../next/master.md#wave2-b)",
        "- 当前阶段：wave2-b",
        "",
      ].join("\n"),
    );

    const resolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projDir));
    expect(resolved.status).toBe("needs_check");
    expect(resolved.activeLeaves).toHaveLength(2);
    expect(
      resolved.conflicts.some(
        (c) => c.code === "parallel_leaves_conflict" || c.code === "leaf_plan_mismatch",
      ),
    ).toBe(true);
    const conflictSources = resolved.conflicts.flatMap((c) => c.sources);
    expect(conflictSources.some((s) => s.includes("session-a.md"))).toBe(true);
    expect(conflictSources.some((s) => s.includes("session-b.md"))).toBe(true);
  });

  it("场景 ④b 活跃任务卡与 plan.md 唯一总纲指向冲突时返回 needs_check 且标明 leaf_plan_mismatch", () => {
    const projDir = createTempDir("wave2a-plan-leaf-mismatch-");

    writeFile(
      projDir,
      "docs/harness/plan.md",
      [
        "# Project Alpha Plan",
        "",
        "**接手只看 [总纲 · 第二波](next/master-v2.md#wave2)**。",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/next/master-v2.md",
      ["# 总纲 v2", "", "<a id=\"wave2\"></a>", "## 第二波", "现役范围。"].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/stages/old-stage.md",
      ["# 第一波", "", "<a id=\"phase1\"></a>", "## 旧阶段", "历史范围。"].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/leaves/stale-leaf.md",
      [
        "# 旧会话残留任务卡",
        "",
        "- 所属总纲：[旧阶段](../stages/old-stage.md#phase1)",
        "",
      ].join("\n"),
    );

    const resolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projDir));
    expect(resolved.status).toBe("needs_check");
    expect(resolved.conflicts.some((c) => c.code === "leaf_plan_mismatch")).toBe(true);
    const conflictSources = resolved.conflicts.flatMap((c) => c.sources);
    expect(conflictSources.some((s) => s.includes("stale-leaf.md"))).toBe(true);
  });

  it("场景 ⑤ 无关联对话的历史任务包直开（done/handoffs/stages），并严格拒绝 ../ 越界与符号链接逃逸", () => {
    const projDir = createTempDir("wave2a-packets-proj-");
    const outsideDir = createTempDir("wave2a-packets-outside-");
    const secretFile = writeFile(outsideDir, "secret.md", "# OUTSIDE SECRET\nDo not leak.\n");

    writeFile(
      projDir,
      "docs/harness/done/2026-12-01-alpha-task.md",
      [
        "# 历史任务包 Alpha",
        "",
        "无任何关联对话 ID，纯文档留档。",
        "详见 [总纲说明](../next/master.md#wave2) 与 [验收报告](../reports/verify.md)。",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/handoffs/2026-12-02-handoff.md",
      [
        "# 交接记录",
        "",
        "接手请读 [历史任务](../done/2026-12-01-alpha-task.md)。",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/stages/stage-beta.md",
      [
        "# 阶段 Beta",
        "",
        "核心里程碑文档，未绑定线程。",
        "",
      ].join("\n"),
    );

    writeFile(projDir, "docs/harness/next/master.md", "# Master\n<a id=\"wave2\"></a>\n## Wave2\n");
    writeFile(projDir, "docs/harness/reports/verify.md", "# Verify\nOK\n");

    // 构造文件符号链接逃逸 + 目录符号链接逃逸
    fs.symlinkSync(secretFile, path.join(projDir, "docs", "harness", "done", "symlink-escape.md"));
    fs.symlinkSync(outsideDir, path.join(projDir, "docs", "harness", "handoffs", "linked-outside"), "dir");

    const packets = HarnessTaskPacketSummarySchema.array().parse(listHarnessTaskPackets(projDir));
    const relPaths = packets.map((p) => p.relPath);
    expect(relPaths).toContain("docs/harness/done/2026-12-01-alpha-task.md");
    expect(relPaths).toContain("docs/harness/handoffs/2026-12-02-handoff.md");
    expect(relPaths).toContain("docs/harness/stages/stage-beta.md");
    expect(relPaths.some((p) => p.includes("symlink-escape"))).toBe(false);
    expect(relPaths.some((p) => p.includes("linked-outside"))).toBe(false);

    const donePacket = packets.find((p) => p.relPath === "docs/harness/done/2026-12-01-alpha-task.md")!;
    expect(donePacket.category).toBe("done");
    expect(donePacket.linkedThreadId).toBeNull();

    const detail = HarnessTaskPacketDetailSchema.parse(
      readHarnessTaskPacket(projDir, donePacket.relPath),
    );
    expect(detail.linkedThreadId).toBeNull();
    expect(detail.content).toContain("无任何关联对话 ID，纯文档留档。");
    expect(detail.links.length).toBeGreaterThanOrEqual(2);
    const masterLink = detail.links.find((l) => l.href.includes("master.md"));
    expect(masterLink).toBeDefined();
    expect(masterLink?.anchor).toBe("wave2");
    expect(masterLink?.resolvedRelPath).toBe("docs/harness/next/master.md");

    // 同样直开 handoff 和 stage 历史包
    const handoffDetail = HarnessTaskPacketDetailSchema.parse(
      readHarnessTaskPacket(projDir, "docs/harness/handoffs/2026-12-02-handoff.md"),
    );
    expect(handoffDetail.category).toBe("handoff");
    expect(handoffDetail.linkedThreadId).toBeNull();
    expect(handoffDetail.content).toContain("接手请读");

    const stageDetail = HarnessTaskPacketDetailSchema.parse(
      readHarnessTaskPacket(projDir, "docs/harness/stages/stage-beta.md"),
    );
    expect(stageDetail.category).toBe("stage");
    expect(stageDetail.linkedThreadId).toBeNull();

    // 路径越界与符号链接逃逸必须安全拒绝
    expect(() => readHarnessTaskPacket(projDir, "../secret.md")).toThrow();
    expect(() => readHarnessTaskPacket(projDir, "docs/harness/../../../etc/hosts")).toThrow();
    expect(() => readHarnessTaskPacket(projDir, "/etc/hosts")).toThrow();
    expect(() => readHarnessTaskPacket(projDir, "docs/harness/done/symlink-escape.md")).toThrow();
    expect(() => readHarnessTaskPacket(projDir, "docs/harness/handoffs/linked-outside/secret.md")).toThrow();
  });

  it("R1 P1-3a：plan.md 入口前插入旧报告链接时不被误选为总纲，精准命中正式入口指向", () => {
    const projDir = createTempDir("wave2a-plan-pre-entry-link-");
    fs.mkdirSync(path.join(projDir, "docs", "harness", "leaves"), { recursive: true });

    writeFile(
      projDir,
      "docs/harness/plan.md",
      [
        "# Project Alpha Plan",
        "",
        "> 背景参考：上一轮交付详见 [历史终验报告](reports/2026-12-10-old-report.md)（仅供回查，非当前总纲）。",
        "",
        "## 当前入口",
        "",
        "**接手只看 [唯一总纲 · 第二波](next/current-master.md#phase2)**。",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/reports/2026-12-10-old-report.md",
      ["# 历史终验报告", "", "旧阶段报告内容，绝不可误当总纲。"].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/next/current-master.md",
      [
        "# 唯一总纲",
        "",
        "<a id=\"phase2\"></a>",
        "## 第二波 · 现役总纲",
        "",
        "真正的现役总纲范围摘要。",
        "",
      ].join("\n"),
    );

    const resolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projDir));
    expect(resolved.status).toBe("ok");
    expect(resolved.masterPlan?.relPath).toBe("docs/harness/next/current-master.md");
    expect(resolved.masterPlan?.anchor).toBe("phase2");
    expect(resolved.masterPlan?.scopeSummary).toContain("真正的现役总纲范围摘要");
  });

  it("R1 P1-3b：plan.md 入口区并列两条竞争总纲链接时显式返回 status=needs_check", () => {
    const projDir = createTempDir("wave2a-plan-competing-masters-");
    fs.mkdirSync(path.join(projDir, "docs", "harness", "leaves"), { recursive: true });

    writeFile(
      projDir,
      "docs/harness/plan.md",
      [
        "# Project Alpha Plan",
        "",
        "## 当前入口",
        "",
        "**接手只看 [总纲甲](next/master-a.md#phase2) 或 [总纲乙](next/master-b.md#phase2)**。",
        "",
      ].join("\n"),
    );

    writeFile(
      projDir,
      "docs/harness/next/master-a.md",
      ["# 总纲甲", "", "<a id=\"phase2\"></a>", "## 第二波甲", "方案甲范围。"].join("\n"),
    );
    writeFile(
      projDir,
      "docs/harness/next/master-b.md",
      ["# 总纲乙", "", "<a id=\"phase2\"></a>", "## 第二波乙", "方案乙范围。"].join("\n"),
    );

    const resolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projDir));
    expect(resolved.status).toBe("needs_check");
    expect(resolved.conflicts.length).toBeGreaterThanOrEqual(1);
    const sources = resolved.conflicts.flatMap((c) => c.sources);
    expect(sources.some((s) => s.includes("master-a.md") || s.includes("plan.md"))).toBe(true);
    expect(sources.some((s) => s.includes("master-b.md") || s.includes("plan.md"))).toBe(true);
  });

  it("Astra R2 P1-A：入口指向 master.md#phase2 时，leaves 指向同文件子锚点 #wave2-a 返回 ok，指向另一顶层阶段 #phase3 返回 needs_check(leaf_plan_mismatch)", () => {
    const masterMd = [
      "# Project Alpha 全景总纲",
      "",
      "<a id=\"phase2\"></a>",
      "## 第二波 · 核心能力",
      "",
      "第二波总览范围说明。",
      "",
      "<a id=\"wave2-a\"></a>",
      "### 主线 A · 原话与计划",
      "",
      "第二波下属子主线 A 范围。",
      "",
      "<a id=\"phase3\"></a>",
      "## 第三波 · 远期演进",
      "",
      "第三波顶层阶段，与第二波平级互斥。",
      "",
    ].join("\n");

    const planMd = [
      "# Project Alpha Plan",
      "",
      "## 当前入口",
      "",
      "**接手只看 [总纲 · 第二波](next/master.md#phase2)**。",
      "",
    ].join("\n");

    // 1. leaves/ 指向同一总纲文件的子锚点 #wave2-a -> 允许并判定为 ok
    const projOk = createTempDir("wave2a-p1a-subanchor-ok-");
    writeFile(projOk, "docs/harness/plan.md", planMd);
    writeFile(projOk, "docs/harness/next/master.md", masterMd);
    writeFile(
      projOk,
      "docs/harness/leaves/leaf-wave2a.md",
      [
        "# 主线 A 任务卡",
        "",
        "- 所属总纲：[主线 A](../next/master.md#wave2-a)",
        "",
      ].join("\n"),
    );

    const okRes = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projOk));
    expect(okRes.status).toBe("ok");
    expect(okRes.conflicts).toEqual([]);
    expect(okRes.activeLeaves).toHaveLength(1);
    expect(okRes.masterPlan?.relPath).toBe("docs/harness/next/master.md");
    expect(okRes.masterPlan?.anchor).toBe("phase2");

    // 2. leaves/ 指向同一总纲文件的另一顶层阶段 #phase3 -> 必须返回 needs_check 且含 leaf_plan_mismatch
    const projMismatch = createTempDir("wave2a-p1a-other-phase-");
    writeFile(projMismatch, "docs/harness/plan.md", planMd);
    writeFile(projMismatch, "docs/harness/next/master.md", masterMd);
    writeFile(
      projMismatch,
      "docs/harness/leaves/leaf-phase3.md",
      [
        "# 第三波任务卡",
        "",
        "- 所属总纲：[第三波](../next/master.md#phase3)",
        "",
      ].join("\n"),
    );

    const mismatchRes = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projMismatch));
    expect(mismatchRes.status).toBe("needs_check");
    expect(mismatchRes.conflicts.some((c) => c.code === "leaf_plan_mismatch")).toBe(true);
    expect(
      mismatchRes.conflicts.flatMap((c) => c.sources).some((s) => s.includes("leaf-phase3.md")),
    ).toBe(true);
  });
});

describe("Wave 2A · A2 待办清单与想法箱 B2 无损直读", () => {
  it("无损解析 4 种中文状态（[待办]/[在做]/[待验]/[完成]）、[等你定]/[等你验]+decisionId、[AI 提]、相对出处路径与讨论组 ref 锚点", () => {
    const planMd = [
      "# Project Alpha Plan",
      "",
      "## 待办清单",
      "",
      "- [待办] 补齐面板五格流水线 ｜ 出处：[总纲 B2](next/roadmap.md#wave2-b) ｜ 2026-12-16",
      "- [在做] 修命令行本人消息漏读 ｜ 出处：[总纲 A2](next/roadmap.md#wave2-a) ｜ 2026-12-16",
      "- [待验] [等你定] 审阅界面交互原型 [decisionId:dec-proto-v1] ｜ 出处：[原型](./prototypes/index.html) ｜ 2026-12-16",
      "- [待验] [等你验] [AI 提] 真机复验原话链路 [decisionId:dec-verify-v2] ｜ 出处：[讨论结论](discussions/2026-12-16-room-alpha.md#item-7f3a9c12) ｜ 2026-12-16 [ref:discussions/2026-12-16-room-alpha.md#item-7f3a9c12]",
      "- [完成] 完成基线锁定与文档对齐 ｜ 出处：[交接单](handoffs/2026-12-15-closeout.md) ｜ 2026-12-15",
      "",
    ].join("\n");

    const items = ProjectTodoItemSchema.array().parse(
      parseProjectTodoList(planMd, "docs/harness/plan.md"),
    );
    expect(items).toHaveLength(5);

    expect(items[0]).toMatchObject({
      status: "todo",
      waitingKind: null,
      date: "2026-12-16",
    });
    expect(items[0]?.title).toContain("补齐面板五格流水线");
    expect(items[0]?.source?.resolvedRelPath).toBe("docs/harness/next/roadmap.md");
    expect(items[0]?.source?.anchor).toBe("wave2-b");

    expect(items[1]).toMatchObject({
      status: "in_progress",
      date: "2026-12-16",
    });

    expect(items[2]).toMatchObject({
      status: "pending_verify",
      waitingKind: "decision",
      waitingLabel: "等你定",
      decisionId: "dec-proto-v1",
      date: "2026-12-16",
    });
    expect(items[2]?.source?.resolvedRelPath).toBe("docs/harness/prototypes/index.html");

    expect(items[3]).toMatchObject({
      status: "pending_verify",
      waitingKind: "verify",
      waitingLabel: "等你验",
      decisionId: "dec-verify-v2",
      authorKind: "ai",
      discussionRef: "discussions/2026-12-16-room-alpha.md#item-7f3a9c12",
      date: "2026-12-16",
    });
    expect(items[3]?.source?.resolvedRelPath).toBe("docs/harness/discussions/2026-12-16-room-alpha.md");
    expect(items[3]?.source?.anchor).toBe("item-7f3a9c12");

    expect(items[4]).toMatchObject({
      status: "done",
      date: "2026-12-15",
    });
  });

  it("R1 P1-3c：出处文件名含旧日期 2026-12-13 时，待办 date 仍准确读出行尾 ｜ 2026-12-16", () => {
    const planMd = [
      "## 待办清单",
      "",
      "- [待办] 对齐项目面板与计划直读 ｜ 出处：[总纲 B2](next/project-evolution-2026-12-13.md#wave2-b) ｜ 2026-12-16",
      "- [~] 收口原话追踪 ｜ 出处：[历史方案](next/roadmap-2026-12-13.md#wave2-a) ｜ 2026-12-16",
      "",
    ].join("\n");

    const items = ProjectTodoItemSchema.array().parse(
      parseProjectTodoList(planMd, "docs/harness/plan.md"),
    );
    expect(items).toHaveLength(2);
    expect(items[0]?.source?.resolvedRelPath).toBe("docs/harness/next/project-evolution-2026-12-13.md");
    expect(items[0]?.date).toBe("2026-12-16");
    expect(items[1]?.source?.resolvedRelPath).toBe("docs/harness/next/roadmap-2026-12-13.md");
    expect(items[1]?.date).toBe("2026-12-16");
  });

  it("契约对齐校验：交接单约定 checkbox（[ ]/[~]/[?]/[x]）与标题后置 [等你验]/[AI 提] 语法解析", () => {
    const planMd = [
      "## 待办清单",
      "",
      "- [ ] 整理清理清单 ｜ 出处：[总纲](next/roadmap.md#wave2-a) ｜ 2026-12-16",
      "- [~] 补齐单测矩阵 ｜ 出处：[测试计划](stages/stage-a.md) ｜ 2026-12-16",
      "- [?] 核对跨端同步效果 [等你验] [decisionId:dec-sync-01] [AI 提] ｜ 出处：[总纲](next/roadmap.md#sync) ｜ 2026-12-16",
      "- [x] 归档旧方案草稿 ｜ 出处：[记录](done/old.md) ｜ 2026-12-15",
      "",
    ].join("\n");

    const items = ProjectTodoItemSchema.array().parse(
      parseProjectTodoList(planMd, "docs/harness/plan.md"),
    );
    expect(items).toHaveLength(4);
    expect(items.map((i) => i.status)).toEqual(["todo", "in_progress", "pending_verify", "done"]);
    expect(items[2]?.waitingKind).toBe("verify");
    expect(items[2]?.authorKind).toBe("ai");
    expect(items[2]?.decisionId).toBe("dec-sync-01");
  });

  it("想法箱作者与渠道共存（[2026-12-16] [AI 提] [来源:早报] 等），且讨论组稳定锚点转待办不丢作者、可去重", () => {
    const ideasMd = [
      "# 想法箱",
      "",
      "- [2026-12-16] [本人] [来源:原话] 在右侧面板完成格增加经验回流入口 ｜ 出处：[总纲](next/roadmap.md#wave2-b)",
      "- [2026-12-16] [AI 提] [来源:早报] 建议对超过 30 天的测试报告自动清理 ｜ 出处：[晨报](reports/2026-12-16.md)",
      "- [2026-12-16] [AI 提] [来源:讨论组·仅建议] 导出结论前预估额度消耗 ｜ 出处：[讨论结论](discussions/2026-12-16-room-beta.md#item-2b8d4e01) [ref:discussions/2026-12-16-room-beta.md#item-2b8d4e01]",
      "- [2026-12-16] [本人] [来源:讨论组·待拍板] 讨论组结论按事项拆分回链 ｜ 出处：[讨论结论](discussions/2026-12-16-room-beta.md#item-9c4e1a05) [ref:discussions/2026-12-16-room-beta.md#item-9c4e1a05]",
      "",
    ].join("\n");

    const ideas = ProjectIdeaItemSchema.array().parse(
      parseProjectIdeaBox(ideasMd, "docs/harness/ideas.md"),
    );
    expect(ideas).toHaveLength(4);

    // 1. 本人 + 原话
    expect(ideas[0]).toMatchObject({
      date: "2026-12-16",
      authorKind: "human",
      channel: "quote",
    });

    // 2. [2026-12-16] [AI 提] [来源:早报] 共存
    expect(ideas[1]).toMatchObject({
      date: "2026-12-16",
      authorKind: "ai",
      channel: "briefing",
    });
    expect(ideas[1]?.title).toContain("30 天");
    expect(ideas[1]?.source?.resolvedRelPath).toBe("docs/harness/reports/2026-12-16.md");

    // 3. 讨论组仅建议（AI 提 + room_suggest + 稳定锚点）
    expect(ideas[2]).toMatchObject({
      date: "2026-12-16",
      authorKind: "ai",
      channel: "room_suggest",
      discussionRef: "discussions/2026-12-16-room-beta.md#item-2b8d4e01",
    });

    // 4. 讨论组待拍板（本人 + room_pending + 稳定锚点）
    expect(ideas[3]).toMatchObject({
      date: "2026-12-16",
      authorKind: "human",
      channel: "room_pending",
      discussionRef: "discussions/2026-12-16-room-beta.md#item-9c4e1a05",
    });

    // 验证当该讨论组想法转入待办后，双方可通过唯一 discussionRef 识别去重且不丢 [AI 提] 作者归属
    const promotedTodoMd = [
      "## 待办清单",
      "",
      `- [待办] [AI 提] ${ideas[2]!.title} ｜ 出处：[讨论结论](${ideas[2]!.discussionRef}) ｜ 2026-12-16 [ref:${ideas[2]!.discussionRef}]`,
      "",
    ].join("\n");
    const promotedTodos = ProjectTodoItemSchema.array().parse(
      parseProjectTodoList(promotedTodoMd, "docs/harness/plan.md"),
    );
    expect(promotedTodos).toHaveLength(1);
    expect(promotedTodos[0]?.authorKind).toBe("ai");
    expect(promotedTodos[0]?.discussionRef).toBe(ideas[2]?.discussionRef);

    // 模拟 B2 去重扫描：已存在的 discussionRef 集合命中，阻止重复建项
    const existingRefs = new Set([
      ...promotedTodos.map((t) => t.discussionRef).filter(Boolean),
      ...ideas.map((i) => i.discussionRef).filter(Boolean),
    ]);
    expect(existingRefs.has("discussions/2026-12-16-room-beta.md#item-2b8d4e01")).toBe(true);
    expect(existingRefs.size).toBe(2);
  });

  it("契约对齐校验：交接单约定竖线分隔想法箱语法（- YYYY-MM-DD ｜ [本人|AI 提] ｜ [来源:讨论待拍板]）", () => {
    const handoffStyleIdeas = [
      "# 想法箱",
      "",
      "- 2026-12-16 ｜ [本人] ｜ [来源:原话] ｜ 经验回流入口 ｜ 出处：[总纲](next/roadmap.md#wave2-b)",
      "- 2026-12-16 ｜ [AI 提] ｜ [来源:讨论仅建议] ｜ 预估额度消耗 ｜ 出处：[讨论结论](discussions/2026-12-16-room-beta.md#item-2b8d4e01) [ref:discussions/2026-12-16-room-beta.md#item-2b8d4e01]",
      "",
    ].join("\n");

    const ideas = ProjectIdeaItemSchema.array().parse(
      parseProjectIdeaBox(handoffStyleIdeas, "docs/harness/ideas.md"),
    );
    expect(ideas).toHaveLength(2);
    expect(ideas[0]).toMatchObject({ date: "2026-12-16", authorKind: "human", channel: "quote" });
    expect(ideas[1]).toMatchObject({ date: "2026-12-16", authorKind: "ai", channel: "room_suggest" });
  });

  it("Astra R2 P1-B：ideas.md 含裸 kb:// 出处（无 Markdown []() 括号）时，结构化 source 非空且准确指向 kb:// 地址", () => {
    const bareKbIdeasMd = [
      "# 想法箱",
      "",
      "- [2026-12-16] [AI 提] [来源:早报] 建议自动聚合每日构建耗时趋势 ｜ 出处：kb://工具/每日任务记录/20261216.md",
      "- 2026-12-16 ｜ [本人] ｜ [来源:原话] ｜ 后续把整理记录直连想法箱 ｜ 出处：kb://工具/每日任务记录/20261216.md",
      "",
    ].join("\n");

    const ideas = ProjectIdeaItemSchema.array().parse(
      parseProjectIdeaBox(bareKbIdeasMd, "docs/harness/ideas.md"),
    );
    expect(ideas).toHaveLength(2);

    expect(ideas[0]).toMatchObject({
      date: "2026-12-16",
      authorKind: "ai",
      channel: "briefing",
    });
    expect(ideas[0]?.title).toContain("建议自动聚合每日构建耗时趋势");
    expect(ideas[0]?.source).not.toBeNull();
    expect(ideas[0]?.source?.href).toBe("kb://工具/每日任务记录/20261216.md");
    expect(ideas[0]?.source?.label).toBeTruthy();

    expect(ideas[1]).toMatchObject({
      date: "2026-12-16",
      authorKind: "human",
      channel: "quote",
    });
    expect(ideas[1]?.title).toContain("后续把整理记录直连想法箱");
    expect(ideas[1]?.source).not.toBeNull();
    expect(ideas[1]?.source?.href).toBe("kb://工具/每日任务记录/20261216.md");
    expect(ideas[1]?.source?.label).toBeTruthy();
  });
});

describe("Wave 2A · A3 错题本真实日历日期排序", () => {
  it("混合顶部倒序新插、中间旧条、底部正序追加与无日期段时，严格按真实日历日期降序且无日期置底", () => {
    const mixedMistakesMd = [
      "# Project Alpha 错题本",
      "",
      "## 使用说明（无日期）",
      "- 本文件用于记录跨任务高频踩坑，请勿随意删除历史条目。",
      "",
      "## 2026-12-16 · 顶部倒序新插条目",
      "- 现象：仅检查最后几行会漏掉顶部新插。",
      "",
      "## 2026-12-15 · 顶部昨日条目",
      "- 现象：事件总线被后续注册覆写。",
      "",
      "## 2026-12-08 · 中间较早条目",
      "- 现象：正则误伤单字条件。",
      "",
      "## 2026-12-10 · 底部正序追加（较旧）",
      "- 现象：队列清理未做幂等保护。",
      "",
      "## 2026-12-15 · 底部正序追加（昨日）",
      "- 现象：旧缓存未随文档修改失效。",
      "",
      "## 2026-12-16 · 底部正序追加（最新）",
      "- 现象：仅按文件前几行读取会漏掉底部新追加的同日最新条目。",
      "",
    ].join("\n");

    const entries = MistakeEntrySchema.array().parse(parseMistakesByDate(mixedMistakesMd, 2026));
    expect(entries).toHaveLength(7);

    // 严格降序不变量：sortDayKey 单调不增
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i - 1]!.sortDayKey).toBeGreaterThanOrEqual(entries[i]!.sortDayKey);
    }

    // 顶部与底部的两条 2026-12-16 必须全部排在所有 2026-12-15 之前
    expect(entries[0]?.date).toBe("2026-12-16");
    expect(entries[1]?.date).toBe("2026-12-16");
    expect(new Set([entries[0]?.heading, entries[1]?.heading])).toEqual(
      new Set(["2026-12-16 · 顶部倒序新插条目", "2026-12-16 · 底部正序追加（最新）"]),
    );

    // 接着是两条 2026-12-15
    expect(entries[2]?.date).toBe("2026-12-15");
    expect(entries[3]?.date).toBe("2026-12-15");

    // 然后 2026-12-10 在 2026-12-08 之前
    expect(entries[4]?.date).toBe("2026-12-10");
    expect(entries[5]?.date).toBe("2026-12-08");

    // 无日期说明段必须置底
    expect(entries[6]?.date).toBeNull();
    expect(entries[6]?.heading).toContain("使用说明");
  });
});

describe("Wave 2A/2B · A1 混乱目录找对主计划四项盲区补洞（本人 8a664554 批准）", () => {
  it("盲区 ④ 入口段无 Markdown 链接时，识别反引号或裸写本地 .md#anchor 路径并排除辅助文件", () => {
    const projDir = createTempDir("wave2b-plan-bare-entry-");
    writeFile(
      projDir,
      "docs/harness/plan.md",
      [
        "# 裸路径入口计划",
        "",
        "## 当前入口",
        "历史错题看 `docs/harness/MISTAKES.md`，当前总纲看 `docs/harness/next/real-master.md#wave2`。",
        "",
      ].join("\n"),
    );
    writeFile(
      projDir,
      "docs/harness/next/real-master.md",
      [
        "# 真实总纲",
        "",
        '<a id="wave1"></a>',
        "## 第一波（已完成）",
        "旧阶段内容。",
        "",
        '<a id="wave2"></a>',
        "## 第二波 · 裸路径命中",
        "成功通过反引号裸路径定位到第二波正文。",
        "",
      ].join("\n"),
    );

    const resolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projDir));
    expect(resolved.status).toBe("ok");
    expect(resolved.masterPlan?.relPath).toBe("docs/harness/next/real-master.md");
    expect(resolved.masterPlan?.anchor).toBe("wave2");
    expect(resolved.masterPlan?.scopeSummary).toContain("反引号裸路径定位");
  });

  it("盲区 ① 无 #anchor 单文件或总纲多阶段时，自动跳过已完结旧章节，绝不把顶部的第一阶段(已完成)假绿当当前阶段", () => {
    const projDir = createTempDir("wave2b-plan-skip-completed-");
    writeFile(
      projDir,
      "docs/harness/plan.md",
      [
        "# 单文件多阶段计划",
        "",
        "## 第一阶段 · 基础搭建（已完成）",
        "第一阶段旧说明。",
        "",
        "## 第二阶段 · 核心闭环",
        "第二阶段正在推进的真实范围。",
        "",
      ].join("\n"),
    );

    const resolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projDir));
    expect(resolved.status).toBe("ok");
    expect(resolved.currentStage).toContain("第二阶段");
    expect(resolved.masterPlan?.scopeSummary).toContain("第二阶段正在推进的真实范围");
    expect(resolved.masterPlan?.scopeSummary).not.toContain("第一阶段旧说明");
  });

  it("盲区 ② 无 #anchor 剔除已完结后仍剩 ≥2 个未标当前/进行中的候选阶段时，报 ambiguous_stage 待核对", () => {
    const projDir = createTempDir("wave2b-plan-multi-open-stages-");
    writeFile(
      projDir,
      "docs/harness/plan.md",
      [
        "# 计划入口",
        "",
        "接手只看 next/unanchored.md。",
        "",
      ].join("\n"),
    );
    writeFile(
      projDir,
      "docs/harness/next/unanchored.md",
      [
        "# 无锚点多阶段总纲",
        "",
        "## 第一阶段（已上线）",
        "已上线旧内容。",
        "",
        "## 第二阶段 · 账单系统",
        "候选阶段二。",
        "",
        "## 第三阶段 · 跨机协同",
        "候选阶段三。",
        "",
      ].join("\n"),
    );

    const resolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projDir));
    expect(resolved.status).toBe("needs_check");
    expect(resolved.conflicts.some((c) => c.code === "ambiguous_stage")).toBe(true);
  });

  it("盲区 ③ next/ 顶层存在晚于 plan.md 与当前总纲的未引用新方案文件时，不偷换 masterPlan 但挂待核对提醒；且本仓 syn-v2 保持 ok", () => {
    const projDir = createTempDir("wave2b-plan-newer-unreferenced-");
    const planFile = writeFile(
      projDir,
      "docs/harness/plan.md",
      ["# 计划", "", "接手只看 [第一版总纲](next/v1.md#p1)。", ""].join("\n"),
    );
    const v1File = writeFile(
      projDir,
      "docs/harness/next/v1.md",
      ["# 第一版总纲", "", '<a id="p1"></a>', "## 阶段一", "v1 范围。", ""].join("\n"),
    );
    const v2File = writeFile(
      projDir,
      "docs/harness/next/v2-new-roadmap.md",
      ["# 第二版全新演进方案", "", "## 阶段二", "刚写完但忘改 plan.md 入口的新方案。", ""].join("\n"),
    );

    const oldSec = Math.floor(Date.now() / 1000) - 3600;
    const newSec = Math.floor(Date.now() / 1000) + 60;
    fs.utimesSync(planFile, oldSec, oldSec);
    fs.utimesSync(v1File, oldSec, oldSec);
    fs.utimesSync(v2File, newSec, newSec);

    const resolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(projDir));
    expect(resolved.masterPlan?.relPath).toBe("docs/harness/next/v1.md");
    expect(resolved.status).toBe("needs_check");
    expect(
      resolved.conflicts.some(
        (c) => c.code === "ambiguous_stage" && c.sources.includes("docs/harness/next/v2-new-roadmap.md"),
      ),
    ).toBe(true);

    // 对照隔离夹具：plan.md 已带锚点指向最新总纲，且 next/ 中仅有更早的历史方案时返回 status: "ok" 零误报
    const cleanDir = createTempDir("wave2b-plan-clean-anchored-");
    const cleanPlan = writeFile(
      cleanDir,
      "docs/harness/plan.md",
      ["# 计划", "", "接手只看 [当前总纲](next/v2-current.md#execution)。", ""].join("\n"),
    );
    const cleanOld = writeFile(
      cleanDir,
      "docs/harness/next/v1-legacy.md",
      ["# 旧版方案", "", "## 阶段一", "历史内容。", ""].join("\n"),
    );
    const cleanCur = writeFile(
      cleanDir,
      "docs/harness/next/v2-current.md",
      ["# 当前总纲", "", '<a id="execution"></a>', "## 当前执行", "现役范围。", ""].join("\n"),
    );
    fs.utimesSync(cleanOld, oldSec, oldSec);
    fs.utimesSync(cleanPlan, newSec, newSec);
    fs.utimesSync(cleanCur, newSec, newSec);
    const cleanResolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(cleanDir));
    expect(cleanResolved.status).toBe("ok");
    expect(cleanResolved.conflicts).toEqual([]);
    expect(cleanResolved.masterPlan?.relPath).toBe("docs/harness/next/v2-current.md");
    expect(cleanResolved.masterPlan?.anchor).toBe("execution");

    // 实跑主仓 syn-v2 真实 docs/harness/：校验命中当前现役总纲且盲区 ③（未挂入 next/ 方案）零误报
    // （注：当前 plan.md 首段使用「本波执行方案正本」且未带 #anchor，正文中提及 `AGENTS.md`，
    // 解析器按规则报 ambiguous_stage 提醒属预期，但不应误报 missing_target 或「未挂入 plan.md」）
    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：docs/harness/next/plan-v0324-morning-overhaul-and-codex-oauth-2026-12-30.md（已在 v0.3.25 总纲升级后替换）
    // 新预期：docs/harness/next/plan-v0325-morning-redesign-and-session-fix-2026-12-30.md（当前挂入 docs/harness/plan.md 的现役总纲）
    const selfResolved = ProjectHarnessPlanResolutionSchema.parse(resolveProjectHarnessPlan(process.cwd()));
    expect(selfResolved.masterPlan?.relPath).toBe("docs/harness/next/plan-v0325-morning-redesign-and-session-fix-2026-12-30.md");
    expect(selfResolved.conflicts.some((c) => c.message.includes("未挂入 plan.md"))).toBe(false);
    expect(selfResolved.conflicts.some((c) => c.code !== "ambiguous_stage")).toBe(false);
  });
});
