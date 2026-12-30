// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function collectRendererSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectRendererSourceFiles(full, out);
    } else if (
      entry.isFile() &&
      /\.(?:ts|tsx)$/.test(entry.name) &&
      !/\.test\.(?:ts|tsx)$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts")
    ) {
      out.push(full);
    }
  }
  return out;
}

function countLines(filePath: string): number {
  const text = fs.readFileSync(filePath, "utf8");
  return text.length === 0 ? 0 : text.split(/\r?\n/).length - (text.endsWith("\n") ? 1 : 0);
}

describe("v0.3.6 W3-D: frontend 7 large components split & 5 pure-render surfaces", () => {
  it("keeps 0 renderer files > 1,200 lines and respects CORE_SPLIT_FILE_CEILINGS", () => {
    const rendererDir = path.join(REPO_ROOT, "src/renderer");
    const files = collectRendererSourceFiles(rendererDir);
    expect(files.length).toBeGreaterThan(0);

    const oversized = files
      .map((f) => ({ rel: path.relative(REPO_ROOT, f).split(path.sep).join("/"), lines: countLines(f) }))
      .filter((entry) => entry.lines > 1200);
    expect(oversized).toEqual([]);

    const coreCeilings: [string, number][] = [
      ["src/renderer/store/workbenchStore.ts", 600],
      ["src/renderer/features/chat/ChatView.tsx", 800],
      ["src/renderer/features/chat/DraftChatView.tsx", 800],
      ["src/renderer/features/chat/BotDraftChatView.tsx", 800],
      ["src/renderer/features/chat/ActiveThreadView.tsx", 800],
      ["src/renderer/widgets/ChatCore/ContextBadge.tsx", 800],
      ["src/renderer/features/usage/UsageView.tsx", 800],
      ["src/renderer/store/unifiedInbox.ts", 200],
    ];
    for (const [rel, ceiling] of coreCeilings) {
      expect(countLines(path.join(REPO_ROOT, rel)), `${rel} <= ${ceiling}`).toBeLessThanOrEqual(ceiling);
    }
  });

  it("preserves public re-exports from all 7 split frontend modules", async () => {
    const appMod = await import("../src/renderer/App");
    expect(typeof appMod.App).toBe("function");

    const modelPickerMod = await import("../src/renderer/widgets/ChatCore/ModelPicker");
    expect(typeof modelPickerMod.ModelPicker).toBe("function");
    expect(typeof modelPickerMod.groupEntryModelFamilies).toBe("function");
    expect(typeof modelPickerMod.pickPreferredVariant).toBe("function");
    expect(typeof modelPickerMod.entryDisplayName).toBe("function");
    expect(typeof modelPickerMod.resolveTriggerModelDisplay).toBe("function");
    expect(typeof modelPickerMod.parseModelEffort).toBe("function");
    expect(typeof modelPickerMod.hasPrebakedEffortModelId).toBe("function");

    const chatTranscriptMod = await import("../src/renderer/widgets/ChatCore/ChatTranscript");
    expect(typeof chatTranscriptMod.ChatTranscript).toBe("object"); // memo component
    expect(typeof chatTranscriptMod.ErrorEnvelopeView).toBe("function");
    expect(typeof chatTranscriptMod.ApprovalCard).toBe("function");
    expect(typeof chatTranscriptMod.summarizeToolOutput).toBe("function");
    expect(typeof chatTranscriptMod.projectAssistantBlocksForView).toBe("function");
    expect(typeof chatTranscriptMod.stripThinking).toBe("function");

    const markdownMod = await import("../src/renderer/widgets/ChatCore/MarkdownBody");
    expect(typeof markdownMod.default).toBe("object"); // memo component
    expect(typeof markdownMod.ProjectImage).toBe("function");
    // Aligned with owner decision 2026-12-30 21:21 (v0.3.26): RemoteImagePlaceholder removed and replaced by RemoteImage for direct external image display.
    expect(typeof markdownMod.RemoteImage).toBe("function");
    expect(typeof markdownMod.stabilizeStreamingMarkdown).toBe("function");
    expect(typeof markdownMod.highlightCode).toBe("function");

    const memoryMod = await import("../src/renderer/features/memory/MemoryView");
    expect(typeof memoryMod.MemoryView).toBe("function");
    expect(typeof memoryMod.MemoryPanel).toBe("function");
    expect(typeof memoryMod.DocumentReader).toBe("function");
    expect(typeof memoryMod.KbSyncAlertBanner).toBe("function");
    expect(typeof memoryMod.KbSyncNoticeBanner).toBe("function");
    expect(typeof memoryMod.NodePicker).toBe("function");
    expect(typeof memoryMod.classifyKbPrimaryFreshness).toBe("function");
    expect(typeof memoryMod.readableDiff).toBe("function");
    expect(typeof memoryMod.summarizeFileDiff).toBe("function");
    expect(typeof memoryMod.classifyMemoryChange).toBe("function");
    expect(typeof memoryMod.humanizeMemoryChangeSummary).toBe("function");

    const opsMod = await import("../src/renderer/features/ops/OpsView");
    expect(typeof opsMod.OpsView).toBe("function");
    expect(Array.isArray(opsMod.opsTabs)).toBe(true);
    expect(opsMod.opsTabs).toHaveLength(3);
    expect(typeof opsMod.MemoryBill).toBe("function");
    expect(typeof opsMod.serverTone).toBe("function");
    expect(typeof opsMod.runTone).toBe("function");
    expect(typeof opsMod.extractSelectedInboxAlertKey).toBe("function");
    expect(typeof opsMod.isBackupOpsAlertKey).toBe("function");

    const inboxMod = await import("../src/renderer/features/todo/UnifiedInboxPane");
    expect(typeof inboxMod.UnifiedInboxPane).toBe("function");
    expect(typeof inboxMod.TodoInboxView).toBe("function");
    expect(typeof inboxMod.validExternalUrl).toBe("function");
  });

  it("ensures the 5 remaining surfaces stay pure-render without heavy drag-and-drop or forbidden imports", () => {
    const surfaceFiles = [
      "src/renderer/features/memory/MemoryView.tsx",
      "src/renderer/features/memory/memoryHelpers.ts",
      "src/renderer/features/memory/MemoryBanners.tsx",
      "src/renderer/features/memory/MemoryDocumentReader.tsx",
      "src/renderer/features/capabilities/McpPanel.tsx",
      "src/renderer/features/capabilities/McpDetailDrawer.tsx",
      "src/renderer/features/capabilities/WorkflowsView.tsx",
      "src/renderer/features/capabilities/ToolboxView.tsx",
      "src/renderer/features/ops/OpsView.tsx",
      "src/renderer/features/ops/opsShared.tsx",
      "src/renderer/features/ops/OpsHostsTab.tsx",
      "src/renderer/features/ops/OpsComputePanels.tsx",
      "src/renderer/features/ops/OpsDeviceDrawer.tsx",
      "src/renderer/features/ops/OpsMonitorsAlertsTab.tsx",
      "src/renderer/features/ops/OpsSchedulesLogsTab.tsx",
      "src/renderer/features/archived/ArchivedView.tsx",
      "src/renderer/features/settings/SettingsView.tsx",
      "src/renderer/features/settings/SettingsPanel.tsx",
      "src/renderer/features/settings/MascotSettingsBlock.tsx",
    ];

    for (const rel of surfaceFiles) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      expect(content, `${rel} must not add drag-and-drop`).not.toMatch(/draggable\s*=|onDragStart|onDrop|@dnd-kit/);
      expect(content, `${rel} must not use unsafe HTML or native select`).not.toMatch(/<select|<datalist|innerHTML|dangerouslySetInnerHTML/);
    }
  });
});
