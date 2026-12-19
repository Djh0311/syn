import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { WorkflowStore } from "../src/kernel/memory/workflows";
import { listHarnessTemplates } from "../src/kernel/harness/harnessTemplates";
import {
  DEFAULT_KB_SEED_MARKER,
  STARTER_KB_TEMPLATE_FILES,
} from "../src/kernel/memory/defaultKbBootstrap";
import { KB_META_DIR } from "../src/kernel/memory/markdownStorePaths";
// @ts-expect-error verify-arch.mjs is an untyped ESM script
import { runVerifyArch } from "../scripts/verify-arch.mjs";
import { fixture } from "./kernelFixture";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function assertNoGenericPrivacyLeaks(content: string, label: string) {
  const dir = makeTempDir("syn-open-kb-scan-");
  fs.mkdirSync(path.join(dir, "src", "shared"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "src", "shared", "sample.ts"),
    `export const doc = ${JSON.stringify(content)};\n`,
    "utf8",
  );
  const res = runVerifyArch(dir, ["--only", "no-private-hardcoding"]);
  expect(res.ok, `${label} triggered no-private-hardcoding: ${JSON.stringify(res.violations)}`).toBe(true);
}

describe("无 Obsidian 首次启动默认本地知识库模板、脱敏工作流与示范 Skill", () => {
  test("未配置 kbDir 时首次启动自动初始化 <dataDir>/kb 并落地脱敏样板与 3 份通用工作流，且幂等不复活", async () => {
    const f = await fixture({ kbDir: undefined });
    const kbDir = path.join(f.dataDir, "kb");

    expect(fs.existsSync(kbDir)).toBe(true);
    expect(fs.existsSync(path.join(kbDir, "我是谁.md"))).toBe(true);
    expect(fs.existsSync(path.join(kbDir, "我是谁.example.md"))).toBe(true);
    expect(fs.existsSync(path.join(kbDir, "AGENTS.example.md"))).toBe(true);
    expect(fs.existsSync(path.join(kbDir, "README.md"))).toBe(true);
    expect(fs.existsSync(path.join(kbDir, KB_META_DIR, DEFAULT_KB_SEED_MARKER))).toBe(true);

    // 通过 HTTP /api/workflows 开箱立即可读 3 份通用脱敏工作流
    const wfPayload = await f.client.getWorkflows();
    expect(wfPayload.exists).toBe(true);
    expect(wfPayload.items).toHaveLength(3);
    expect(wfPayload.items.map((i) => i.id).sort()).toEqual([
      "starter-handoff",
      "starter-plan",
      "starter-verify",
    ]);

    // 所有样板文件内容均通过仓库零隐私硬编码门禁（私有仓会同时校验全部私有词条）
    for (const tpl of STARTER_KB_TEMPLATE_FILES) {
      const content = fs.readFileSync(path.join(kbDir, tpl.relPath), "utf8");
      assertNoGenericPrivacyLeaks(content, tpl.relPath);
    }

    // 用户编辑样板或删除其中一份工作流后重启：不覆写、不复活
    const exampleWhoami = path.join(kbDir, "我是谁.example.md");
    fs.writeFileSync(exampleWhoami, "# 自定义样板内容\n", "utf8");
    const removedWorkflow = path.join(kbDir, "工作流", "长对话总结与交接.md");
    fs.rmSync(removedWorkflow);

    await f.restart();
    expect(fs.readFileSync(exampleWhoami, "utf8")).toBe("# 自定义样板内容\n");
    expect(fs.existsSync(removedWorkflow)).toBe(false);
    const afterRestartWf = await f.client.getWorkflows();
    expect(afterRestartWf.items).toHaveLength(2);
  });

  test("已显式配置外部知识库目录（如用户自有 Obsidian Vault）时不往该目录写入样板文件", () => {
    const dataDir = makeTempDir("syn-ext-kb-data-");
    const userVaultDir = makeTempDir("syn-ext-kb-vault-");
    fs.writeFileSync(path.join(userVaultDir, "MyNotes.md"), "# Existing Vault\n", "utf8");
    fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ kbDir: userVaultDir }), "utf8");

    const store = new MarkdownStore(dataDir);
    expect(store.kbDir).toBe(fs.realpathSync(userVaultDir));
    expect(fs.existsSync(path.join(userVaultDir, "我是谁.example.md"))).toBe(false);
    expect(fs.existsSync(path.join(userVaultDir, "AGENTS.example.md"))).toBe(false);
    expect(fs.existsSync(path.join(userVaultDir, "工作流"))).toBe(false);
    expect(fs.readFileSync(path.join(userVaultDir, "MyNotes.md"), "utf8")).toBe("# Existing Vault\n");
  });

  test("已有旧版 <dataDir>/kb-sandbox 且无 <dataDir>/kb 时保持向后兼容", () => {
    const dataDir = makeTempDir("syn-legacy-kb-");
    const legacyKb = path.join(dataDir, "kb-sandbox");
    fs.mkdirSync(legacyKb, { recursive: true });
    fs.writeFileSync(path.join(legacyKb, "我是谁.md"), "# 旧画像\n", "utf8");

    const store = new MarkdownStore(dataDir);
    expect(store.kbDir).toBe(fs.realpathSync(legacyKb));
    expect(fs.readFileSync(path.join(legacyKb, "我是谁.md"), "utf8")).toBe("# 旧画像\n");
    const wf = new WorkflowStore(store, () => []);
    expect(wf.listWorkflows().items).toHaveLength(3);
  });

  test("settings.json 损坏或 kbDir 失效进入 fail-safe 只读时，绝不落地默认样板文件", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const dataDir = makeTempDir("syn-failsafe-kb-");
    fs.writeFileSync(path.join(dataDir, "settings.json"), "{broken-json", "utf8");

    const store = new MarkdownStore(dataDir);
    expect(store.getStorageMode()).toBe("fail-safe");
    expect(fs.existsSync(path.join(dataDir, "kb", "我是谁.example.md"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "kb", "AGENTS.example.md"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "kb", "工作流"))).toBe(false);
  });

  test("内置 Harness 3 套模板随仓可用且仓库仅附带 1 个脱敏官方示范 Skill", () => {
    const dataDir = makeTempDir("syn-harness-tpl-");
    const templates = listHarnessTemplates(dataDir);
    expect(templates.map((t) => t.templateId)).toEqual(["lite", "sw", "vid"]);
    for (const tpl of templates) {
      assertNoGenericPrivacyLeaks(JSON.stringify(tpl), `harness:${tpl.templateId}`);
    }

    const officialSkillsRoot = path.resolve(import.meta.dirname, "..", "extras", "official-skills");
    const skillDirs = fs
      .readdirSync(officialSkillsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(skillDirs).toEqual(["syn-starter-brief"]);

    const skillContent = fs.readFileSync(
      path.join(officialSkillsRoot, "syn-starter-brief", "SKILL.md"),
      "utf8",
    );
    expect(skillContent).toContain("name: syn-starter-brief");
    assertNoGenericPrivacyLeaks(skillContent, "extras/official-skills/syn-starter-brief/SKILL.md");
  });
});
