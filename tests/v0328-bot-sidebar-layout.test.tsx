// @vitest-environment happy-dom
import { ensureTestStorage } from "./testStorage";
import { act, createElement as h, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MASTER_ASSISTANT_BOT_ID } from "../src/shared/contracts/mascot";
import { KernelSnapshot, type BotRecord, type ProjectRecord, type ThreadRecord } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import {
  BOT_SIDEBAR_LAYOUT_STORAGE_KEY,
  isBotSidebarLayoutState,
  reorderSubsetInOrder,
} from "../src/renderer/features/bots/botSidebarLayout";

const T0 = "2027-01-01T08:00:00.000Z";
const T1 = "2027-01-01T09:00:00.000Z";
const T2 = "2027-01-01T10:00:00.000Z";
const T3 = "2027-01-01T11:00:00.000Z";
const T4 = "2027-01-02T16:00:00.000Z";

function makeProject(projectId: string, name: string, machineId = "m-wsl"): ProjectRecord {
  return {
    projectId,
    machineId,
    name,
    cwd: `/tmp/${projectId}`,
    isSystem: false,
    createdAt: T0,
    updatedAt: T0,
  };
}

function makeBot(overrides: Partial<BotRecord> & { botId: string; name: string }): BotRecord {
  return {
    entryId: "codex",
    modelId: "gpt-5.4",
    mode: "persistent",
    recipeFile: `${overrides.botId}.md`,
    allowedCommands: [],
    maxNativeCompacts: 2,
    nativeCompactCount: 0,
    compactTriggerRatio: 0.6,
    postCompactRolloverRatio: 0.58,
    fallbackRolloverRatio: 0.65,
    status: "idle",
    enabled: true,
    createdAt: T1,
    updatedAt: T1,
    ...overrides,
  };
}

function makeThread(overrides: Partial<ThreadRecord> & { threadId: string; botId: string; projectId: string }): ThreadRecord {
  return {
    entryId: "codex",
    originKind: "bot",
    title: "默认标题",
    status: "idle",
    archived: false,
    queuedCount: 0,
    createdAt: T1,
    updatedAt: T1,
    lastActivityAt: T1,
    ...overrides,
  };
}

function makeNode(
  nodeId: string,
  label: string,
  osKind: "wsl" | "mac",
  opts: { projects?: ProjectRecord[]; bots?: BotRecord[]; threads?: ThreadRecord[] },
) {
  const machineId = `m-${nodeId}`;
  const snap = KernelSnapshot.parse({
    epoch: `ep-${nodeId}`,
    seq: 1,
    machine: { machineId, displayName: label, hostname: label, osKind },
    entries: [],
    projects: opts.projects ?? [],
    pendingApprovals: [],
    touchedFilesByThread: {},
    threads: opts.threads ?? [],
    bots: opts.bots ?? [],
    schedules: [],
  });
  return {
    config: { nodeId, label, baseUrl: `http://localhost/${nodeId}`, isLocal: osKind === "wsl", token: "tok" },
    snapshot: snap,
    status: "online" as const,
  };
}

let host: HTMLDivElement;
let root: Root;
let prevNodes: ReturnType<typeof store.useWorkbench.getState>["nodes"];

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.innerHTML = "";
  document.body.appendChild(host);
  root = createRoot(host);
  prevNodes = store.useWorkbench.getState().nodes;
});

afterEach(() => {
  act(() => root.unmount());
  act(() => store.useWorkbench.setState({ nodes: prevNodes, selected: undefined, draftBotChat: undefined }));
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderEl(element: ReactNode) {
  await act(async () => {
    root.render(element);
  });
}

async function clickEl(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
}

async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function keydownEl(el: HTMLElement, key: string, code = key) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true }));
  });
}

/** Drives real @dnd-kit KeyboardSensor sorting on vertical list sortable items. */
async function keyboardMoveSortable(
  items: HTMLElement[],
  fromIndex: number,
  direction: "ArrowDown" | "ArrowUp",
  steps = 1,
) {
  items.forEach((el, idx) => {
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(0, (idx - fromIndex) * 48, 220, 44));
  });
  const handle = items[fromIndex].querySelector<HTMLElement>('[aria-roledescription="sortable"]')!;
  expect(handle).toBeTruthy();
  handle.focus();
  await keydownEl(handle, " ", "Space");
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5));
  });
  for (let i = 0; i < steps; i++) {
    await keydownEl(handle, direction, direction);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
  await keydownEl(handle, " ", "Space");
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5));
  });
}

function getSectionBotIds(sectionSelector: string): string[] {
  const sec = host.querySelector(sectionSelector);
  if (!sec) return [];
  return [...sec.querySelectorAll<HTMLElement>("[data-bot-row]")].map((el) => el.dataset.botRow!);
}

function getSectionBotKeys(sectionSelector: string): string[] {
  const sec = host.querySelector(sectionSelector);
  if (!sec) return [];
  return [...sec.querySelectorAll<HTMLElement>("[data-bot-row]")].map((el) => el.dataset.botKey!);
}

describe("v0.3.28 BotSidebarPane fixed order, AppleSortable DnD, pinning, and custom groups", () => {
  it("1. keeps project bots in stable fixed order even when updatedAt/lastActivityAt changes, and appends new bots at the tail", async () => {
    const projects = [makeProject("p1", "甲项目"), makeProject("p2", "乙项目"), makeProject("p3", "丙项目")];
    const b1 = makeBot({ botId: "b-alpha", name: "甲项目 · 项目助手", projectId: "p1", isProjectAssistant: true, createdAt: T1, updatedAt: T1, activeThreadId: "t1" });
    const b2 = makeBot({ botId: "b-beta", name: "乙项目 · 项目助手", projectId: "p2", isProjectAssistant: true, createdAt: T2, updatedAt: T3, activeThreadId: "t2" });
    const bDisabled = makeBot({ botId: "b-off", name: "停用项目 · 项目助手", projectId: "p3", isProjectAssistant: true, enabled: false, createdAt: T0, updatedAt: T4 });

    store.useWorkbench.setState({
      nodes: {
        "n-wsl": makeNode("n-wsl", "WSL", "wsl", {
          projects,
          bots: [b2, bDisabled, b1],
          threads: [
            makeThread({ threadId: "t1", botId: "b-alpha", projectId: "p1", lastActivityAt: T1 }),
            makeThread({ threadId: "t2", botId: "b-beta", projectId: "p2", lastActivityAt: T3 }),
          ],
        }),
      },
    });

    await renderEl(h(BotSidebarPane, { onSelectBot: vi.fn() }));
    // Enabled first sorted by createdAt asc (b-alpha T1 -> b-beta T2), disabled last (b-off)
    expect(getSectionBotIds('[data-testid="bot-sidebar-group-project"]')).toEqual(["b-alpha", "b-beta", "b-off"]);

    // Update b-beta's thread activity to latest T4 -> MUST NOT jump above b-alpha!
    await act(async () => {
      store.useWorkbench.setState({
        nodes: {
          "n-wsl": makeNode("n-wsl", "WSL", "wsl", {
            projects,
            bots: [
              { ...b2, updatedAt: T4 },
              bDisabled,
              b1,
            ],
            threads: [
              makeThread({ threadId: "t1", botId: "b-alpha", projectId: "p1", lastActivityAt: T1 }),
              makeThread({ threadId: "t2", botId: "b-beta", projectId: "p2", lastActivityAt: T4 }),
            ],
          }),
        },
      });
    });
    expect(getSectionBotIds('[data-testid="bot-sidebar-group-project"]')).toEqual(["b-alpha", "b-beta", "b-off"]);

    // Newly created project bot (even with an earlier createdAt or alphabetical name "A") appends at the very end!
    const bNew = makeBot({ botId: "b-new", name: "AAA 新项目 · 项目助手", projectId: "p1", isProjectAssistant: true, createdAt: T0, updatedAt: T4 });
    await act(async () => {
      store.useWorkbench.setState({
        nodes: {
          "n-wsl": makeNode("n-wsl", "WSL", "wsl", {
            projects,
            bots: [bNew, b2, bDisabled, b1],
          }),
        },
      });
    });
    expect(getSectionBotIds('[data-testid="bot-sidebar-group-project"]')).toEqual(["b-alpha", "b-beta", "b-off", "b-new"]);
  });

  it("2. persists AppleSortable drag reorder across ungrouped bots, inside groups, and group order across remount", async () => {
    const projects = [makeProject("p1", "一"), makeProject("p2", "二"), makeProject("p3", "三")];
    const bots = [
      makeBot({ botId: "b1", name: "项目一", projectId: "p1", isProjectAssistant: true, createdAt: T1 }),
      makeBot({ botId: "b2", name: "项目二", projectId: "p2", isProjectAssistant: true, createdAt: T2 }),
      makeBot({ botId: "b3", name: "项目三", projectId: "p3", isProjectAssistant: true, createdAt: T3 }),
    ];
    store.useWorkbench.setState({ nodes: { "n-wsl": makeNode("n-wsl", "WSL", "wsl", { projects, bots }) } });

    await renderEl(h(BotSidebarPane, { onSelectBot: vi.fn() }));
    const ungrouped = () => host.querySelector('[data-testid="bot-sidebar-ungrouped"]')!;
    const sortableRows = () => [...ungrouped().querySelectorAll<HTMLElement>("[data-sortable-id]")];
    expect(sortableRows().map((el) => el.dataset.sortableId)).toEqual(["n-wsl:b1", "n-wsl:b2", "n-wsl:b3"]);

    // Drag b1 down past b2 in ungrouped list
    await keyboardMoveSortable(sortableRows(), 0, "ArrowDown", 1);
    expect(getSectionBotIds('[data-testid="bot-sidebar-ungrouped"]')).toEqual(["b2", "b1", "b3"]);

    // Create two groups: G1 and G2, move b2 and b1 into G1
    await clickEl(host.querySelector('[data-testid="bot-sidebar-new-group-btn"]'));
    await typeInto(host.querySelector<HTMLInputElement>('[data-testid="bot-group-create-input"]')!, "前端组");
    await clickEl(host.querySelector('[data-testid="bot-group-create-confirm"]'));

    await clickEl(host.querySelector('[data-testid="bot-sidebar-new-group-btn"]'));
    await typeInto(host.querySelector<HTMLInputElement>('[data-testid="bot-group-create-input"]')!, "后端组");
    await clickEl(host.querySelector('[data-testid="bot-group-create-confirm"]'));

    const groups = () => [...host.querySelectorAll<HTMLElement>('[data-testid="bot-sidebar-custom-group"]')];
    expect(groups()).toHaveLength(2);
    const g1Id = groups()[0].dataset.botGroupId!;
    const g2Id = groups()[1].dataset.botGroupId!;

    // Move b2 and b1 into 前端组
    await clickEl(host.querySelector('[data-bot-row="b2"] [data-testid="bot-move-group-btn"]'));
    await clickEl(document.querySelector(`[data-testid="bot-group-pick-${g1Id}"]`));
    await clickEl(host.querySelector('[data-bot-row="b1"] [data-testid="bot-move-group-btn"]'));
    await clickEl(document.querySelector(`[data-testid="bot-group-pick-${g1Id}"]`));

    // Inside 前端组, order is [b2, b1]; drag b2 down past b1 -> [b1, b2]
    const g1Sortable = () => [...host.querySelectorAll<HTMLElement>(`[data-bot-group-id="${g1Id}"] [data-sortable-id]`)];
    expect(g1Sortable().map((el) => el.dataset.sortableId)).toEqual(["n-wsl:b2", "n-wsl:b1"]);
    await keyboardMoveSortable(g1Sortable(), 0, "ArrowDown", 1);
    expect(getSectionBotIds(`[data-bot-group-id="${g1Id}"]`)).toEqual(["b1", "b2"]);

    // Drag group 前端组 down past 后端组 -> [后端组, 前端组]
    const groupSortables = () =>
      [...host.querySelectorAll<HTMLElement>('[data-testid="bot-sidebar-group-project"] > [data-sortable-layout="list"] > [data-sortable-id]')];
    expect(groupSortables().map((el) => el.dataset.sortableId)).toEqual([g1Id, g2Id]);
    await keyboardMoveSortable(groupSortables(), 0, "ArrowDown", 1);

    const groupIdsAfter = [...host.querySelectorAll<HTMLElement>('[data-testid="bot-sidebar-custom-group"]')].map(
      (el) => el.dataset.botGroupId!,
    );
    expect(groupIdsAfter).toEqual([g2Id, g1Id]);

    // Unmount and remount -> all reorders persist from localStorage!
    await renderEl(null);
    await renderEl(h(BotSidebarPane, { onSelectBot: vi.fn() }));
    const groupIdsAfterRemount = [...host.querySelectorAll<HTMLElement>('[data-testid="bot-sidebar-custom-group"]')].map(
      (el) => el.dataset.botGroupId!,
    );
    expect(groupIdsAfterRemount).toEqual([g2Id, g1Id]);
    expect(getSectionBotIds(`[data-bot-group-id="${g1Id}"]`)).toEqual(["b1", "b2"]);
    expect(getSectionBotIds('[data-testid="bot-sidebar-ungrouped"]')).toEqual(["b3"]);
  });

  it("3. pins project bots directly into top core section below master assistant, and unpinning restores original group and fixed order", async () => {
    const projects = [makeProject("p1", "一"), makeProject("p2", "二"), makeProject("p3", "三")];
    const bots = [
      makeBot({ botId: MASTER_ASSISTANT_BOT_ID, name: "总控助理", createdAt: T0, updatedAt: T0 }),
      makeBot({ botId: "b-custom", name: "自定义助手", createdAt: T1, updatedAt: T4 }),
      makeBot({ botId: "b-p1", name: "项目甲", projectId: "p1", isProjectAssistant: true, createdAt: T1, activeThreadId: "th-p1" }),
      makeBot({ botId: "b-p2", name: "项目乙", projectId: "p2", isProjectAssistant: true, createdAt: T2, activeThreadId: "th-p2" }),
      makeBot({ botId: "b-p3", name: "项目丙", projectId: "p3", isProjectAssistant: true, createdAt: T3 }),
    ];
    store.useWorkbench.setState({ nodes: { "n-wsl": makeNode("n-wsl", "WSL", "wsl", { projects, bots }) } });

    await renderEl(h(BotSidebarPane, { onSelectBot: vi.fn() }));

    // Create group "重点" and place b-p1, b-p2, b-p3 in it
    await clickEl(host.querySelector('[data-testid="bot-sidebar-new-group-btn"]'));
    await typeInto(host.querySelector<HTMLInputElement>('[data-testid="bot-group-create-input"]')!, "重点");
    await clickEl(host.querySelector('[data-testid="bot-group-create-confirm"]'));
    const groupId = host.querySelector<HTMLElement>('[data-testid="bot-sidebar-custom-group"]')!.dataset.botGroupId!;

    for (const id of ["b-p1", "b-p2", "b-p3"]) {
      await clickEl(host.querySelector(`[data-bot-row="${id}"] [data-testid="bot-move-group-btn"]`));
      await clickEl(document.querySelector(`[data-testid="bot-group-pick-${groupId}"]`));
    }
    expect(getSectionBotIds(`[data-bot-group-id="${groupId}"]`)).toEqual(["b-p1", "b-p2", "b-p3"]);

    // Pin middle bot b-p2 via hover pin button
    await clickEl(host.querySelector('[data-bot-row="b-p2"] [data-testid="bot-pin-btn"]'));

    // Top core section now shows: master FIRST, then pinned b-p2, then b-custom!
    expect(getSectionBotIds('[data-testid="bot-sidebar-group-core"]')).toEqual([
      MASTER_ASSISTANT_BOT_ID,
      "b-p2",
      "b-custom",
    ]);
    expect(host.querySelector('[data-bot-row="b-p2"] [data-testid="bot-pin-badge"]')).toBeTruthy();
    // Group "重点" now has [b-p1, b-p3]
    expect(getSectionBotIds(`[data-bot-group-id="${groupId}"]`)).toEqual(["b-p1", "b-p3"]);

    // Unpin b-p2 via right-click context menu -> returns to group "重点" at its EXACT middle position [b-p1, b-p2, b-p3]
    const pinnedBtn = host.querySelector<HTMLButtonElement>('[data-bot-row="b-p2"] button')!;
    await act(async () => {
      pinnedBtn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 80 }));
    });
    expect(document.querySelector('[data-testid="bot-menu-toggle-pin"]')?.textContent).toContain("取消置顶");
    // Context menu also keeps existing "复制对话 ID"
    expect(document.body.textContent).toContain("复制对话 ID");
    await clickEl(document.querySelector('[data-testid="bot-menu-toggle-pin"]'));

    expect(getSectionBotIds('[data-testid="bot-sidebar-group-core"]')).toEqual([MASTER_ASSISTANT_BOT_ID, "b-custom"]);
    expect(getSectionBotIds(`[data-bot-group-id="${groupId}"]`)).toEqual(["b-p1", "b-p2", "b-p3"]);
  });

  it("4. supports create (with non-empty validation), rename, collapse/expand, move in/out, and delete group without deleting bots", async () => {
    const projects = [makeProject("p1", "甲"), makeProject("p2", "乙")];
    const bots = [
      makeBot({ botId: "b1", name: "甲助手", projectId: "p1", isProjectAssistant: true, createdAt: T1 }),
      makeBot({ botId: "b2", name: "乙助手", projectId: "p2", isProjectAssistant: true, createdAt: T2 }),
    ];
    store.useWorkbench.setState({ nodes: { "n-wsl": makeNode("n-wsl", "WSL", "wsl", { projects, bots }) } });

    await renderEl(h(BotSidebarPane, { onSelectBot: vi.fn() }));

    // Empty name validation blocks group creation
    await clickEl(host.querySelector('[data-testid="bot-sidebar-new-group-btn"]'));
    await typeInto(host.querySelector<HTMLInputElement>('[data-testid="bot-group-create-input"]')!, "   ");
    await clickEl(host.querySelector('[data-testid="bot-group-create-confirm"]'));
    expect(host.querySelectorAll('[data-testid="bot-sidebar-custom-group"]')).toHaveLength(0);

    // Valid name creates group
    await typeInto(host.querySelector<HTMLInputElement>('[data-testid="bot-group-create-input"]')!, "日常项目");
    await keydownEl(host.querySelector<HTMLInputElement>('[data-testid="bot-group-create-input"]')!, "Enter");
    const groupEl = host.querySelector<HTMLElement>('[data-testid="bot-sidebar-custom-group"]')!;
    expect(groupEl).toBeTruthy();
    const groupId = groupEl.dataset.botGroupId!;
    expect(groupEl.textContent).toContain("日常项目");

    // Rename group
    await clickEl(host.querySelector(`[data-testid="bot-group-rename-btn-${groupId}"]`));
    const renameInput = host.querySelector<HTMLInputElement>('[data-testid="bot-group-rename-input"]')!;
    await typeInto(renameInput, "核心主线");
    await keydownEl(renameInput, "Enter");
    expect(host.querySelector(`[data-bot-group-id="${groupId}"]`)?.textContent).toContain("核心主线");

    // Move b1 into group via hover button, and b2 via context menu
    await clickEl(host.querySelector('[data-bot-row="b1"] [data-testid="bot-move-group-btn"]'));
    await clickEl(document.querySelector(`[data-testid="bot-group-pick-${groupId}"]`));

    const b2Btn = host.querySelector<HTMLButtonElement>('[data-bot-row="b2"] button')!;
    await act(async () => {
      b2Btn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 90 }));
    });
    await clickEl(document.querySelector(`[data-testid="bot-menu-group-${groupId}"]`));
    expect(getSectionBotIds(`[data-bot-group-id="${groupId}"]`)).toEqual(["b1", "b2"]);
    expect(host.querySelector(`[data-bot-group-id="${groupId}"] [data-testid="bot-group-count"]`)?.textContent).toBe("2");

    // Move b2 back to ungrouped
    await clickEl(host.querySelector('[data-bot-row="b2"] [data-testid="bot-move-group-btn"]'));
    await clickEl(document.querySelector('[data-testid="bot-group-pick-ungrouped"]'));
    expect(getSectionBotIds(`[data-bot-group-id="${groupId}"]`)).toEqual(["b1"]);
    expect(getSectionBotIds('[data-testid="bot-sidebar-ungrouped"]')).toEqual(["b2"]);

    // Collapse group -> hides b1 and persists across remount
    await clickEl(host.querySelector(`[data-testid="bot-group-toggle-${groupId}"]`));
    expect(host.querySelector(`[data-bot-group-id="${groupId}"] [data-bot-row="b1"]`)).toBeNull();
    await renderEl(null);
    await renderEl(h(BotSidebarPane, { onSelectBot: vi.fn() }));
    expect(host.querySelector(`[data-bot-group-id="${groupId}"] [data-bot-row="b1"]`)).toBeNull();

    // Expand group -> b1 reappears
    await clickEl(host.querySelector(`[data-testid="bot-group-toggle-${groupId}"]`));
    expect(host.querySelector(`[data-bot-group-id="${groupId}"] [data-bot-row="b1"]`)).toBeTruthy();

    // Delete group -> group disappears, b1 automatically returns to ungrouped with ZERO bot deletion!
    await clickEl(host.querySelector(`[data-testid="bot-group-delete-btn-${groupId}"]`));
    expect(host.querySelectorAll('[data-testid="bot-sidebar-custom-group"]')).toHaveLength(0);
    expect(getSectionBotIds('[data-testid="bot-sidebar-ungrouped"]')).toEqual(["b1", "b2"]);
  });

  it("5. works seamlessly with 全部/WSL/Mac node filter (preserving hidden node state) and enforces isExpertSubagentBot isolation", async () => {
    const wslNode = makeNode("n-wsl", "台式机 · WSL", "wsl", {
      projects: [makeProject("p-wsl", "WSL项目", "m-n-wsl")],
      bots: [
        makeBot({ botId: MASTER_ASSISTANT_BOT_ID, name: "总控助理", createdAt: T0 }),
        makeBot({ botId: "b-shared", name: "WSL 同ID项目助手", projectId: "p-wsl", isProjectAssistant: true, createdAt: T1 }),
        makeBot({ botId: "b-expert-1", name: "内部审计专家", parentBotId: "b-shared", projectId: "p-wsl", isProjectAssistant: true, createdAt: T1 }),
        makeBot({ botId: "b-expert-2", name: "总控下属专家", parentBotId: MASTER_ASSISTANT_BOT_ID, createdAt: T1 }),
      ],
    });
    const macNode = makeNode("n-mac", "笔记本 · Mac", "mac", {
      projects: [makeProject("p-mac", "Mac项目", "m-n-mac")],
      bots: [
        makeBot({ botId: "b-shared", name: "Mac 同ID项目助手", projectId: "p-mac", isProjectAssistant: true, createdAt: T2 }),
        makeBot({ botId: "b-mac-2", name: "Mac 次项目助手", projectId: "p-mac", isProjectAssistant: true, createdAt: T3 }),
      ],
    });
    store.useWorkbench.setState({ nodes: { "n-wsl": wslNode, "n-mac": macNode } });

    await renderEl(h(BotSidebarPane, { onSelectBot: vi.fn() }));

    // Expert subagent bots are strictly excluded from sidebar
    expect(host.textContent).not.toContain("内部审计专家");
    expect(host.textContent).not.toContain("总控下属专家");
    expect(host.querySelector('[data-bot-row="b-expert-1"]')).toBeNull();
    expect(host.querySelector('[data-bot-row="b-expert-2"]')).toBeNull();

    // Multi-machine bots with identical botId get distinct nodeId:botId keys
    expect(getSectionBotKeys('[data-testid="bot-sidebar-group-project"]')).toEqual([
      "n-wsl:b-shared",
      "n-mac:b-shared",
      "n-mac:b-mac-2",
    ]);

    // Create group "跨机重点", move both WSL and Mac bots into it, and pin Mac's b-mac-2
    await clickEl(host.querySelector('[data-testid="bot-sidebar-new-group-btn"]'));
    await typeInto(host.querySelector<HTMLInputElement>('[data-testid="bot-group-create-input"]')!, "跨机重点");
    await clickEl(host.querySelector('[data-testid="bot-group-create-confirm"]'));
    const groupId = host.querySelector<HTMLElement>('[data-testid="bot-sidebar-custom-group"]')!.dataset.botGroupId!;

    await clickEl(host.querySelector('[data-bot-key="n-wsl:b-shared"] [data-testid="bot-move-group-btn"]'));
    await clickEl(document.querySelector(`[data-testid="bot-group-pick-${groupId}"]`));
    await clickEl(host.querySelector('[data-bot-key="n-mac:b-shared"] [data-testid="bot-move-group-btn"]'));
    await clickEl(document.querySelector(`[data-testid="bot-group-pick-${groupId}"]`));
    await clickEl(host.querySelector('[data-bot-key="n-mac:b-mac-2"] [data-testid="bot-pin-btn"]'));

    expect(getSectionBotKeys('[data-testid="bot-sidebar-group-core"]')).toEqual([
      `n-wsl:${MASTER_ASSISTANT_BOT_ID}`,
      "n-mac:b-mac-2",
    ]);
    expect(host.querySelector(`[data-bot-group-id="${groupId}"] [data-testid="bot-group-count"]`)?.textContent).toBe("2");

    // Switch filter to WSL -> only WSL bots visible, group count drops to 1, Mac pinned bot hidden
    const filterBtn = (label: string) =>
      [...host.querySelectorAll<HTMLButtonElement>('[data-testid="bot-sidebar-node-filter"] button')].find(
        (b) => b.textContent === label,
      );
    await clickEl(filterBtn("WSL"));
    expect(getSectionBotKeys('[data-testid="bot-sidebar-group-core"]')).toEqual([`n-wsl:${MASTER_ASSISTANT_BOT_ID}`]);
    expect(getSectionBotKeys(`[data-bot-group-id="${groupId}"]`)).toEqual(["n-wsl:b-shared"]);
    expect(host.querySelector(`[data-bot-group-id="${groupId}"] [data-testid="bot-group-count"]`)?.textContent).toBe("1");

    // Switch filter to Mac -> Mac pinned bot & Mac grouped bot still intact!
    await clickEl(filterBtn("Mac"));
    expect(getSectionBotKeys('[data-testid="bot-sidebar-group-core"]')).toEqual(["n-mac:b-mac-2"]);
    expect(getSectionBotKeys(`[data-bot-group-id="${groupId}"]`)).toEqual(["n-mac:b-shared"]);
    expect(host.querySelector(`[data-bot-group-id="${groupId}"] [data-testid="bot-group-count"]`)?.textContent).toBe("1");

    // Switch back to 全部 -> zero loss of order, group assignment, or pin state!
    await clickEl(filterBtn("全部"));
    expect(getSectionBotKeys('[data-testid="bot-sidebar-group-core"]')).toEqual([
      `n-wsl:${MASTER_ASSISTANT_BOT_ID}`,
      "n-mac:b-mac-2",
    ]);
    expect(getSectionBotKeys(`[data-bot-group-id="${groupId}"]`)).toEqual(["n-wsl:b-shared", "n-mac:b-shared"]);

    // Verify persisted JSON shape passes runtime validator
    const raw = JSON.parse(localStorage.getItem(BOT_SIDEBAR_LAYOUT_STORAGE_KEY)!);
    expect(isBotSidebarLayoutState(raw)).toBe(true);
  });

  it("6. reorderSubsetInOrder preserves hidden/other-group keys in their exact slots", () => {
    expect(reorderSubsetInOrder(["wsl:1", "mac:1", "wsl:2", "wsl:3"], ["wsl:3", "wsl:1"])).toEqual([
      "wsl:3",
      "mac:1",
      "wsl:2",
      "wsl:1",
    ]);
  });
});
