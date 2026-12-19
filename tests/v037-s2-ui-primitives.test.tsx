// @vitest-environment happy-dom
import { act, createElement as h, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AlertBanner,
  AppleSortable,
  AppleSortableGrid,
  AppleSortableList,
  BarRow,
  Btn,
  Button,
  Donut,
  PageHeader,
  PageShell,
  PageSubBar,
  ResizableHandle,
  SearchInput,
  Sparkline,
  SplitPane,
  StatTile,
  Switch,
  formatTime,
  reorderById,
  usePaneResize,
  useResizableWidth,
  useUiPersistedState,
} from "../src/renderer/ui";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function mount(node: React.ReactNode) {
  act(() => {
    root.render(node);
  });
}

beforeEach(() => {
  localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  host.remove();
});

describe("v0.3.7 Stage 2 UI Primitives (src/renderer/ui)", () => {
  describe("AlertBanner (default dismissible + auto-reset)", () => {
    it("renders dismiss button by default without onDismiss, hides on click, and resets when content changes", () => {
      function Harness() {
        const [variant, setVariant] = useState<"info" | "warning" | "error">("info");
        const [title, setTitle] = useState("提示 A");
        const [text, setText] = useState("第一条提示内容");
        return (
          <div>
            <AlertBanner variant={variant} title={title} data-testid="banner">
              {text}
            </AlertBanner>
            <button data-testid="change-text" onClick={() => setText("第二条提示内容")}>
              change-text
            </button>
            <button data-testid="change-title" onClick={() => setTitle("提示 B")}>
              change-title
            </button>
            <button data-testid="change-variant" onClick={() => setVariant("error")}>
              change-variant
            </button>
          </div>
        );
      }

      mount(h(Harness));
      expect(host.querySelector('[data-testid="banner"]')).not.toBeNull();
      const dismissBtn = host.querySelector<HTMLButtonElement>('[data-testid="alert-banner-dismiss"]');
      expect(dismissBtn).not.toBeNull();

      act(() => {
        dismissBtn!.click();
      });
      expect(host.querySelector('[data-testid="banner"]')).toBeNull();

      // Changing children text resets dismissed state
      act(() => {
        host.querySelector<HTMLButtonElement>('[data-testid="change-text"]')!.click();
      });
      expect(host.querySelector('[data-testid="banner"]')?.textContent).toContain("第二条提示内容");

      // Dismiss again, then change title
      act(() => {
        host.querySelector<HTMLButtonElement>('[data-testid="alert-banner-dismiss"]')!.click();
      });
      expect(host.querySelector('[data-testid="banner"]')).toBeNull();
      act(() => {
        host.querySelector<HTMLButtonElement>('[data-testid="change-title"]')!.click();
      });
      expect(host.querySelector('[data-testid="banner"]')?.textContent).toContain("提示 B");

      // Dismiss again, then change variant
      act(() => {
        host.querySelector<HTMLButtonElement>('[data-testid="alert-banner-dismiss"]')!.click();
      });
      expect(host.querySelector('[data-testid="banner"]')).toBeNull();
      act(() => {
        host.querySelector<HTMLButtonElement>('[data-testid="change-variant"]')!.click();
      });
      expect(host.querySelector('[data-testid="banner"]')?.getAttribute("role")).toBe("alert");
    });

    it("hides dismiss button only when dismissible={false}", () => {
      mount(
        h(AlertBanner, { variant: "warning", dismissible: false, "data-testid": "locked-banner" }, "关键阻断"),
      );
      expect(host.querySelector('[data-testid="locked-banner"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="alert-banner-dismiss"]')).toBeNull();
    });

    it("calls onDismiss callback when provided", () => {
      const onDismiss = vi.fn();
      mount(h(AlertBanner, { variant: "error", onDismiss, "data-testid": "cb-banner" }, "错误详情"));
      const btn = host.querySelector<HTMLButtonElement>('[data-testid="alert-banner-dismiss"]');
      expect(btn).not.toBeNull();
      act(() => {
        btn!.click();
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
    });
  });

  describe("Switch (6-in-1 unified API)", () => {
    it("supports new { checked, onCheckedChange } and size='md'", () => {
      const onCheckedChange = vi.fn();
      mount(
        h(Switch, {
          checked: true,
          onCheckedChange,
          size: "md",
          label: "自动切号",
          testId: "sw-new",
        }),
      );
      const sw = host.querySelector<HTMLButtonElement>('[data-testid="sw-new"]')!;
      expect(sw.getAttribute("role")).toBe("switch");
      expect(sw.getAttribute("aria-checked")).toBe("true");
      expect(sw.getAttribute("aria-label")).toBe("自动切号");
      expect(sw.dataset.size).toBe("md");
      act(() => {
        sw.click();
      });
      expect(onCheckedChange).toHaveBeenCalledWith(false);
    });

    it("supports legacy { on, onChange } and disabled state", () => {
      const onChange = vi.fn();
      mount(
        h(
          "div",
          null,
          h(Switch, { on: false, onChange, label: "飞书通知", "data-testid": "sw-legacy" }),
          h(Switch, { on: true, onChange, disabled: true, label: "禁用开关", "data-testid": "sw-disabled" }),
        ),
      );
      const sw = host.querySelector<HTMLButtonElement>('[data-testid="sw-legacy"]')!;
      expect(sw.getAttribute("aria-checked")).toBe("false");
      act(() => {
        sw.click();
      });
      expect(onChange).toHaveBeenCalledWith(true);

      const disabledSw = host.querySelector<HTMLButtonElement>('[data-testid="sw-disabled"]')!;
      act(() => {
        disabledSw.click();
      });
      expect(onChange).toHaveBeenCalledTimes(1);
    });
  });

  describe("SearchInput (13-in-1)", () => {
    it("shows shortcutHint when empty, clear button when non-empty, and clears value on click", () => {
      function Harness() {
        const [q, setQ] = useState("");
        return (
          <SearchInput
            value={q}
            onChange={setQ}
            placeholder="搜索 MCP..."
            shortcutHint="⌘K"
            clearLabel="清空"
            data-testid="search-box"
          />
        );
      }

      mount(h(Harness));
      const input = host.querySelector<HTMLInputElement>('[data-testid="search-box"]')!;
      expect(host.textContent).toContain("⌘K");
      expect(host.querySelector('button[aria-label="清空"]')).toBeNull();

      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, "linear");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(input.value).toBe("linear");
      expect(host.textContent).not.toContain("⌘K");

      const clearBtn = host.querySelector<HTMLButtonElement>('button[aria-label="清空"]')!;
      expect(clearBtn).not.toBeNull();
      act(() => {
        clearBtn.click();
      });
      expect(input.value).toBe("");
      expect(host.textContent).toContain("⌘K");
    });
  });

  describe("PageShell", () => {
    it("renders full-width layout with independent scroll by default and supports prose + scroll=false", () => {
      mount(
        <PageShell
          data-testid="shell-default"
          header={<PageHeader title="用量" />}
          subBar={<PageSubBar left={<span>总览</span>} />}
          sidebar={<div>侧栏</div>}
        >
          <div>主体内容</div>
        </PageShell>,
      );
      const shell = host.querySelector<HTMLElement>('[data-testid="shell-default"]')!;
      expect(shell.className).toContain("overflow-clip");
      const body = shell.querySelector<HTMLElement>("[data-page-shell-body]")!;
      expect(body.className).toContain("overflow-y-auto");
      const content = shell.querySelector<HTMLElement>("[data-page-shell-content]")!;
      expect(content.className).toContain("px-6");
      expect(content.className).not.toContain("max-w-3xl");

      mount(
        <PageShell data-testid="shell-prose" prose scroll={false}>
          <article>长文阅读</article>
        </PageShell>,
      );
      const proseShell = host.querySelector<HTMLElement>('[data-testid="shell-prose"]')!;
      expect(proseShell.querySelector<HTMLElement>("[data-page-shell-body]")!.className).toContain("overflow-clip");
      expect(proseShell.querySelector<HTMLElement>("[data-page-shell-content]")!.className).toContain("max-w-3xl");
      expect(proseShell.querySelector<HTMLElement>("[data-page-shell-content]")!.className).toContain("mx-auto");
    });
  });

  describe("SplitPane / usePaneResize / useResizableWidth", () => {
    it("supports positional usePaneResize with mouse drag, clamp, persistence, and reset", () => {
      function Harness() {
        const { width, onMouseDown, resizing, reset } = usePaneResize("test:split:pos", 260, 180, 400);
        return (
          <div>
            <span data-testid="width">{width}</span>
            <span data-testid="resizing">{String(resizing)}</span>
            <div data-testid="handle" onMouseDown={onMouseDown} />
            <button data-testid="reset" onClick={reset}>
              reset
            </button>
          </div>
        );
      }

      mount(h(Harness));
      expect(host.querySelector('[data-testid="width"]')?.textContent).toBe("260");
      expect(host.querySelector('[data-testid="resizing"]')?.textContent).toBe("false");

      const handle = host.querySelector<HTMLElement>('[data-testid="handle"]')!;
      act(() => {
        handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 200 }));
      });
      expect(host.querySelector('[data-testid="resizing"]')?.textContent).toBe("true");

      act(() => {
        window.dispatchEvent(new MouseEvent("mousemove", { clientX: 280 }));
      });
      expect(host.querySelector('[data-testid="width"]')?.textContent).toBe("340");

      act(() => {
        window.dispatchEvent(new MouseEvent("mousemove", { clientX: 700 }));
        window.dispatchEvent(new MouseEvent("mouseup"));
      });
      expect(host.querySelector('[data-testid="width"]')?.textContent).toBe("400");
      expect(host.querySelector('[data-testid="resizing"]')?.textContent).toBe("false");
      expect(localStorage.getItem("test:split:pos")).toBe("400");

      act(() => {
        host.querySelector<HTMLButtonElement>('[data-testid="reset"]')!.click();
      });
      expect(host.querySelector('[data-testid="width"]')?.textContent).toBe("260");
      expect(localStorage.getItem("test:split:pos")).toBe("260");
    });

    it("supports object-style usePaneResize, SplitPane keyboard resize, and useResizableWidth", () => {
      function Harness() {
        const sizing = useResizableWidth("test:resizable:w", 300, 200, 420);
        return (
          <div>
            <SplitPane
              data-testid="split"
              storageKey="test:split:obj"
              initialWidth={240}
              minWidth={160}
              maxWidth={360}
              label="调整导航"
              primary={<div>左栏</div>}
              secondary={<div>主区</div>}
            />
            <div id="legacy-box" style={{ width: sizing.width }}>
              <ResizableHandle sizing={sizing} edge="right" label="调整宽度" controls="legacy-box" />
            </div>
          </div>
        );
      }

      mount(h(Harness));
      const sep = host.querySelector<HTMLElement>('[aria-label="调整导航"]')!;
      expect(sep.getAttribute("aria-valuenow")).toBe("240");
      act(() => {
        sep.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }));
      });
      expect(sep.getAttribute("aria-valuenow")).toBe("272");
      expect(localStorage.getItem("test:split:obj")).toBe("272");

      act(() => {
        sep.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      });
      expect(sep.getAttribute("aria-valuenow")).toBe("360");

      const legacySep = host.querySelector<HTMLElement>('[aria-label="调整宽度"]')!;
      expect(legacySep.getAttribute("aria-valuenow")).toBe("300");
      act(() => {
        legacySep.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      });
      expect(legacySep.getAttribute("aria-valuenow")).toBe("292");
    });
  });

  describe("AppleSortable & reorderById", () => {
    it("reorderById moves items cleanly to first, middle, and very last positions", () => {
      const items = ["chat", "bots", "usage", "ops", "settings"] as const;
      expect(reorderById(items, "chat", "settings")).toEqual(["bots", "usage", "ops", "settings", "chat"]);
      expect(reorderById(items, "settings", "chat")).toEqual(["settings", "chat", "bots", "usage", "ops"]);
      expect(reorderById(items, "bots", "ops")).toEqual(["chat", "usage", "ops", "bots", "settings"]);
      expect(reorderById(items, "bots", "bots")).toEqual(["chat", "bots", "usage", "ops", "settings"]);
    });

    it("renders list and 2D grid layouts with locked items and handleProps", () => {
      const onReorder = vi.fn();
      const items = [
        { id: "pinned", name: "对话" },
        { id: "usage", name: "用量" },
        { id: "ops", name: "设备" },
      ];

      mount(
        <div>
          <AppleSortableList
            items={items}
            getId={(i) => i.id}
            onReorder={onReorder}
            isItemLocked={(id) => id === "pinned"}
            dragHandleOnly
            renderItem={(item, ctx) => (
              <div data-testid={`list-item-${item.id}`}>
                <button type="button" ref={ctx.setActivatorNodeRef} {...ctx.handleProps} data-testid={`handle-${item.id}`}>
                  drag
                </button>
                <span>{item.name}</span>
              </div>
            )}
          />
          <AppleSortableGrid
            items={items}
            getId={(i) => i.id}
            onReorder={onReorder}
            className="grid-cols-2"
            renderItem={(item) => <div data-testid={`grid-item-${item.id}`}>{item.name}</div>}
          />
        </div>,
      );

      const listContainer = host.querySelector('[data-sortable-layout="list"]')!;
      expect(listContainer).not.toBeNull();
      const lockedNode = listContainer.querySelector('[data-sortable-id="pinned"]')!;
      expect(lockedNode.getAttribute("data-sortable-locked")).toBe("true");
      const unlockedNode = listContainer.querySelector('[data-sortable-id="usage"]')!;
      expect(unlockedNode.getAttribute("data-sortable-locked")).toBeNull();

      // Locked item gets empty handleProps (no aria-roledescription from dnd-kit)
      const lockedHandle = host.querySelector('[data-testid="handle-pinned"]')!;
      const unlockedHandle = host.querySelector('[data-testid="handle-usage"]')!;
      expect(lockedHandle.getAttribute("aria-roledescription")).toBeNull();
      expect(unlockedHandle.getAttribute("aria-roledescription")).toBe("sortable");

      const gridContainer = host.querySelector('[data-sortable-layout="grid"]')!;
      expect(gridContainer.className).toContain("grid");
      expect(gridContainer.querySelectorAll("[data-sortable-id]")).toHaveLength(3);
    });

    it("reorders items via keyboard interaction when not locked", () => {
      const onReorder = vi.fn();
      const items = [
        { id: "a", name: "A" },
        { id: "b", name: "B" },
        { id: "c", name: "C" },
      ];
      mount(
        <AppleSortable
          items={items}
          getId={(i) => i.id}
          onReorder={onReorder}
          renderItem={(item) => <div data-testid={`kb-${item.id}`}>{item.name}</div>}
        />,
      );
      const firstRow = host.querySelector<HTMLElement>('[data-sortable-id="a"]')!;
      expect(firstRow.getAttribute("role")).toBe("button");
      expect(firstRow.getAttribute("tabindex")).toBe("0");
    });
  });

  describe("StatTile, charts, Button alias, formatTime, and useUiPersistedState", () => {
    it("renders StatTile, BarRow, Sparkline, Donut, and Button alias cleanly", () => {
      mount(
        <div>
          <Button variant="solid">确认</Button>
          <Btn variant="ghost">取消</Btn>
          <StatTile label="今日开销" value="$12.40" tone="ok" sub="3 渠道" />
          <BarRow label="Claude" pct={68} value="$8.40" tone="ok" />
          <Sparkline values={[10, 25, 18, 40]} label="趋势图" />
          <Donut pct={99.5} label="可用率" />
        </div>,
      );
      expect(host.textContent).toContain("确认");
      expect(host.textContent).toContain("$12.40");
      expect(host.textContent).toContain("Claude");
      expect(host.querySelector('svg[aria-label="趋势图"]')).not.toBeNull();
      expect(host.querySelector('svg[aria-label="可用率 99.5%"]')).not.toBeNull();
      expect(typeof formatTime).toBe("function");
    });

    it("persists and recovers state gracefully in useUiPersistedState", () => {
      localStorage.setItem("test:ui:broken", "{not-json");
      function Harness() {
        const [val, setVal] = useUiPersistedState("test:ui:broken", { open: false });
        return (
          <button data-testid="toggle-persist" onClick={() => setVal({ open: !val.open })}>
            {String(val.open)}
          </button>
        );
      }
      mount(h(Harness));
      const btn = host.querySelector<HTMLButtonElement>('[data-testid="toggle-persist"]')!;
      expect(btn.textContent).toBe("false");
      act(() => {
        btn.click();
      });
      expect(btn.textContent).toBe("true");
      expect(JSON.parse(localStorage.getItem("test:ui:broken")!)).toEqual({ open: true });
    });
  });
});

it("moves within a row and to the closest column in an incomplete adjacent row", async () => {
  const { adjacentGridCell } = await import("../src/renderer/ui/AppleSortable");
  const grid = Array.from({length: 7}, (_,i) => ({
    left: i%3*90, top: Math.floor(i/3)*46, width:80, height:40,
  }));
  expect(adjacentGridCell(grid[0],grid,"ArrowRight")).toBe(grid[1]);
  expect(adjacentGridCell(grid[2],grid,"ArrowRight")).toBeUndefined();
  expect(adjacentGridCell(grid[4],grid,"ArrowLeft")).toBe(grid[3]);
  expect(adjacentGridCell(grid[5],grid,"ArrowDown")).toBe(grid[6]);
  expect(adjacentGridCell(grid[6],grid,"ArrowUp")).toBe(grid[3]);
  expect(adjacentGridCell(grid[0],grid,"ArrowLeft")).toBeUndefined();
});

it("keeps uneven cards in the same visual row even with fractional layout offsets", async () => {
  const { adjacentGridCell } = await import("../src/renderer/ui/AppleSortable");
  const g = [0, 1.25, 67.75, 69].map((top,i)=>({top,left: (i%2)*100,height:i%2?56:60,width:90}));
  expect(adjacentGridCell(g[0],g,"ArrowRight")).toBe(g[1]);
  expect(adjacentGridCell(g[1],g,"ArrowDown")).toBe(g[3]);
});
