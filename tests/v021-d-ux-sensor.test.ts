// @vitest-environment happy-dom
import fs from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createTelemetryStore } from "../src/main/uxSensorStore";
import { DEFAULT_TELEMETRY_CONFIG as defaults } from "../src/shared/uxSensorSchema";
import { decodePercentRuns, stripUserPath } from "../src/shared/pathPrivacy";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
function tempDir() {
  const dir = fs.mkdtempSync(join(process.cwd(), ".ux-test-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const paths = ["qa.nameZQ", "Qa TesterZQ"].flatMap(n => [
  "/home/" + n + "/x", "/home/" + n, "/Users/" + n, "C:\\Users\\" + n + "\\app.js",
  "c:/users/" + n + "/app.js", "C:%5CUsers%5C" + n + "%5Capp.js",
  "file:///C:/%55sers/" + n + "/app.js", "/mnt/c/Users/" + n + "/x", "\\\\?\\C:\\Users\\" + n + "\\x",
]);
it("B1 strips both account names in all nine path forms", () => {
  for (const path of paths) {
    expect(stripUserPath(path)).toContain("<user>");
    expect(stripUserPath(path)).not.toMatch(/ZQ/);
  }
  expect(decodePercentRuns("%253Ffoo%FF")).toBe("?foo%FF");
  expect(decodePercentRuns("%25253F")).toBe("%3F");
});
it("D-04 repairs a corrupt file by atomically saving a complete configuration", () => {
  const dir = tempDir(), store = createTelemetryStore({ dataDir: dir });
  expect(store.loadTelemetryConfig()).toEqual(defaults);
  fs.writeFileSync(join(dir, "telemetry-config.json"), "{");
  expect(() => store.loadTelemetryConfig()).toThrow();
  store.saveTelemetryConfig({ ...defaults, sensorEnabled: true });
  expect(createTelemetryStore({ dataDir: dir }).loadTelemetryConfig()).toEqual({ ...defaults, sensorEnabled: true });
  if (process.platform !== "win32") expect(fs.statSync(join(dir, "telemetry-config.json")).mode & 0o777).toBe(0o600);
});
