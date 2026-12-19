import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { expect, it, vi } from "vitest";

const source = readFileSync(new URL("../src/main/main.ts", import.meta.url), "utf8");

it("releases the held sleep blocker once when the main window closes", () => {
  // Execute the production controller without booting Electron or real services.
  const start = source.indexOf("export function createSleepBlockerController");
  const end = source.indexOf("const sleepBlocker =", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const body = stripTypeScriptTypes(source.slice(start, end).replace("export function", "function"));
  const createController = new Function(body + "; return createSleepBlockerController;")();
  const api = { start: vi.fn(() => 17), stop: vi.fn() };
  const controller = createController(api);
  controller.update(1, true);
  expect(api.start).toHaveBeenCalledExactlyOnceWith("prevent-app-suspension");
  controller.release();
  expect(api.stop).toHaveBeenCalledExactlyOnceWith(17);
  controller.release();
  expect(api.stop).toHaveBeenCalledTimes(1);
  expect(source).toMatch(/win\.on\("closed",\s*\(\)\s*=>\s*\{\s*win\s*=\s*null;\s*sleepBlocker\.release\(\);[^}]*\}\)/);
});
