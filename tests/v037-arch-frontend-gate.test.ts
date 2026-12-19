// v0.3.7 Stage 2 (W2-C): frontend static architecture gate — real `scripts/verify-arch.mjs` runs, RED -> GREEN.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "..");
const SCRIPT = path.join(REPO_ROOT, "scripts/verify-arch.mjs");
const FE_RULES = [
  "fe-ui-layer",
  "fe-store-layer",
  "fe-widgets-layer",
  "fe-no-sibling-features",
  "fe-no-html5-draggable",
  "fe-no-nested-max-h-scroll",
] as const;

type GateRun = { status: number | null; out: string };

function runGate(cwd: string, rules: readonly string[]): GateRun {
  const res = spawnSync(process.execPath, [SCRIPT, `--only=${rules.join(",")}`], { cwd, encoding: "utf8" });
  return { status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

// A minimal but representative renderer tree that satisfies every frontend rule (including the allowed exceptions).
const CLEAN_FIXTURE: Record<string, string> = {
  "src/shared/format.ts": `export const formatTime = (v: string) => v;\n`,
  "src/renderer/ui/index.ts": `export { formatTime } from "../../shared/format";\nexport const cn = (...p: string[]) => p.join(" ");\n`,
  "src/renderer/ui/Modal.tsx": [
    `import { cn } from "./index";`,
    `export function Modal() {`,
    `  return <div className={cn("max-h-[90vh] overflow-hidden rounded-xl")}><img draggable={false} alt="" /><img draggable="false" alt="" /></div>;`,
    `}`,
    ``,
  ].join("\n"),
  "src/renderer/store/usageFormat.ts": `import { formatTime } from "../../shared/format";\nexport const label = (v: string) => formatTime(v);\n`,
  "src/renderer/widgets/AppShell/threadDrag.ts": `export function writeThreadDrag(dt: DataTransfer | null, id: string) { dt?.setData("text/plain", id); }\n`,
  "src/renderer/widgets/AppShell/SidebarSections.tsx": [
    `import { cn } from "../../ui";`,
    `import { label } from "../../store/usageFormat";`,
    `import { writeThreadDrag } from "./threadDrag";`,
    `// Non-sorting drag source: drop a thread reference into the composer.`,
    `export function ThreadRow({ id }: { id: string }) {`,
    `  return <div className={cn("px-2")} draggable onDragStart={(e) => writeThreadDrag(e.dataTransfer, id)}>{label(id)}</div>;`,
    `}`,
    ``,
  ].join("\n"),
  "src/renderer/features/chat/ChatView.tsx": [
    `import { cn } from "../../ui";`,
    `import { ThreadRow } from "../../widgets/AppShell/SidebarSections";`,
    `import { helper } from "./chatHelpers";`,
    `export function ChatView() {`,
    `  return <pre className={cn("max-h-56 overflow-auto")}><ThreadRow id={helper()} /></pre>;`,
    `}`,
    ``,
  ].join("\n"),
  "src/renderer/features/chat/chatHelpers.ts": `export const helper = () => "t1";\n`,
  "src/renderer/features/usage/UsageView.tsx": `export function UsageView() {\n  return <div className="min-h-0 flex-1 overflow-y-auto">usage</div>;\n}\n`,
  "src/renderer/App.tsx": `import { ChatView } from "./features/chat/ChatView";\nimport { UsageView } from "./features/usage/UsageView";\nexport const App = () => [ChatView, UsageView];\n`,
};

type Injection = { name: string; rules: readonly string[]; expectRule: string; file: string; content: string; mode?: "create" | "append" };

const INJECTIONS: Injection[] = [
  {
    name: "ui/ imports store/",
    rules: FE_RULES,
    expectRule: "fe-ui-layer",
    file: "src/renderer/ui/Leak.tsx",
    content: `import { label } from "../store/usageFormat";\nexport const Leak = () => label("x");\n`,
  },
  {
    name: "store/ imports ui/",
    rules: FE_RULES,
    expectRule: "fe-store-layer",
    file: "src/renderer/store/leak.ts",
    content: `import { cn } from "../ui";\nexport const leak = () => cn("a");\n`,
  },
  {
    name: "widgets/ imports features/",
    rules: FE_RULES,
    expectRule: "fe-widgets-layer",
    file: "src/renderer/widgets/Leak.tsx",
    content: `import { ChatView } from "../features/chat/ChatView";\nexport const Leak = ChatView;\n`,
  },
  {
    name: "features/chat imports sibling features/usage",
    rules: FE_RULES,
    expectRule: "fe-no-sibling-features",
    file: "src/renderer/features/chat/Leak.tsx",
    content: `import { UsageView } from "../usage/UsageView";\nexport const Leak = UsageView;\n`,
  },
  {
    name: "native HTML5 draggable sorting in src/renderer",
    rules: FE_RULES,
    expectRule: "fe-no-html5-draggable",
    file: "src/renderer/widgets/SortList.tsx",
    content: [
      `export function SortList({ ids, move }: { ids: string[]; move: (a: string, b: string) => void }) {`,
      `  return <ul>{ids.map((id) => <li key={id} draggable onDragStart={(e) => e.dataTransfer.setData("text/plain", id)} onDrop={(e) => move(e.dataTransfer.getData("text/plain"), id)}>{id}</li>)}</ul>;`,
      `}`,
      ``,
    ].join("\n"),
  },
  {
    name: "nested max-h-[420px] overflow-y-auto scroll trap in features/",
    rules: FE_RULES,
    expectRule: "fe-no-nested-max-h-scroll",
    file: "src/renderer/features/usage/Trap.tsx",
    content: `export function Trap() {\n  return <div className="max-h-[420px] space-y-1.5 overflow-y-auto pr-1">items</div>;\n}\n`,
  },
  {
    name: "production file over 1,200 lines",
    rules: ["file-size-ratchet"],
    expectRule: "file-size-ratchet",
    file: "src/renderer/features/usage/Huge.ts",
    content: Array.from({ length: 1201 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n",
  },
  {
    name: "legacy flat src/renderer/components/ source file",
    rules: FE_RULES,
    expectRule: "fe-no-sibling-features",
    file: "src/renderer/components/Old.tsx",
    content: `export const Old = 1;\n`,
  },
  {
    name: "split className cn() scroll trap in features/",
    rules: FE_RULES,
    expectRule: "fe-no-nested-max-h-scroll",
    file: "src/renderer/features/chat/SplitTrap.tsx",
    content: `import { cn } from "../../ui";\nexport function SplitTrap() {\n  return <div className={cn("max-h-[320px]", "overflow-auto")}>x</div>;\n}\n`,
  },
];

let fixtureRoot = "";

function writeFixtureFile(rel: string, content: string) {
  const abs = path.join(fixtureRoot, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

beforeAll(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v037-arch-fe-"));
  for (const [rel, content] of Object.entries(CLEAN_FIXTURE)) writeFixtureFile(rel, content);
});

afterAll(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("v0.3.7 verify:arch frontend gate (RED -> GREEN on a real script run)", () => {
  it("registers every frontend rule in ALL_RULES (each accepted by --only)", () => {
    for (const rule of FE_RULES) {
      const run = runGate(fixtureRoot, [rule]);
      expect(run.out).not.toMatch(/Unknown verify:arch rule/);
      expect(run.status, `${rule}: ${run.out}`).toBe(0);
    }
  });

  it("clean fixture (draggable={false}, writeThreadDrag composer drag, modal max-h overflow-hidden, scale max-h pre) is GREEN", () => {
    const run = runGate(fixtureRoot, [...FE_RULES, "file-size-ratchet"]);
    expect(run.status, run.out).toBe(0);
    expect(run.out).toMatch(/\[verify:arch\] PASS/);
  });

  for (const inj of INJECTIONS) {
    it(`${inj.name}: RED with [${inj.expectRule}] then GREEN after restore`, () => {
      const abs = path.join(fixtureRoot, inj.file);
      expect(fs.existsSync(abs)).toBe(false);
      writeFixtureFile(inj.file, inj.content);
      try {
        const red = runGate(fixtureRoot, inj.rules);
        expect(red.status, red.out).not.toBe(0);
        expect(red.out).toContain(`[${inj.expectRule}]`);
        expect(red.out).toContain(inj.file);
      } finally {
        fs.rmSync(abs, { force: true });
        const dir = path.dirname(abs);
        if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      }
      const green = runGate(fixtureRoot, inj.rules);
      expect(green.status, green.out).toBe(0);
    });
  }

  it("writeThreadDrag exemption does not cover a sorting element that also handles onDrop", () => {
    const rel = "src/renderer/widgets/AppShell/SneakySort.tsx";
    writeFixtureFile(
      rel,
      [
        `import { writeThreadDrag } from "./threadDrag";`,
        `export const Row = ({ id, move }: { id: string; move: () => void }) => <div draggable onDragStart={(e) => writeThreadDrag(e.dataTransfer, id)} onDrop={() => move()}>{id}</div>;`,
        ``,
      ].join("\n"),
    );
    try {
      const red = runGate(fixtureRoot, ["fe-no-html5-draggable"]);
      expect(red.status, red.out).not.toBe(0);
      expect(red.out).toContain("[fe-no-html5-draggable]");
    } finally {
      fs.rmSync(path.join(fixtureRoot, rel), { force: true });
    }
    expect(runGate(fixtureRoot, ["fe-no-html5-draggable"]).status).toBe(0);
  });
});

describe("v0.3.7 real repository: whole frontend architecture is clean", () => {
  it("legacy src/renderer/components/ is gone and features/ has the 11 page directories", () => {
    expect(fs.existsSync(path.join(REPO_ROOT, "src/renderer/components"))).toBe(false);
    const features = fs.readdirSync(path.join(REPO_ROOT, "src/renderer/features")).sort();
    expect(features).toEqual(
      ["archived", "audit", "bots", "capabilities", "chat", "memory", "ops", "schedules", "settings", "todo", "usage"].sort(),
    );
    expect(fs.existsSync(path.join(REPO_ROOT, "src/renderer/mascot/MascotSettingsBlock.tsx"))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, "src/renderer/features/settings/MascotSettingsBlock.tsx"))).toBe(true);
  });

  it("all frontend rules pass across the entire repository with 0 violations", () => {
    const run = runGate(REPO_ROOT, FE_RULES);
    expect(run.status, run.out).toBe(0);
  });

  it("file-size-ratchet and no-private-hardcoding pass on the whole repository (1,200-line hard cap, 0 exemptions)", () => {
    const run = runGate(REPO_ROOT, ["file-size-ratchet", "no-private-hardcoding"]);
    expect(run.status, run.out).toBe(0);
  });
});
