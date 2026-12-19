import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error verify-arch.mjs is an untyped ESM script
import { runVerifyArch } from "../scripts/verify-arch.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-open-privacy-"));
  tempDirs.push(dir);
  for (const sub of ["src/shared", "src/kernel", "scripts"]) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }
  fs.writeFileSync(
    path.join(dir, "src/shared/clean.ts"),
    [
      'import os from "node:os";',
      'export const SAMPLE_URL = "http://100.64.0.10:18940";',
      'export const SAMPLE_EMAIL = "contributor@example.test";',
      "export function defaultHome() { return os.homedir(); }",
      "",
    ].join("\n"),
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Public Repository Zero-Privacy Hardcoding Gate", () => {
  it("passes cleanly on generic example code and catches hardcoded personal emails/paths", () => {
    const repo = makeTempRepo();
    expect(runVerifyArch(repo, ["--only", "no-private-hardcoding"]).ok).toBe(true);

    const injectedPath = path.join(repo, "src/shared/leak.ts");
    const samples = [
      `export const email = "${["someone", "gmail.com"].join("@")}";\n`,
      `export const email = "${["123456", "qq.com"].join("@")}";\n`,
      `export const localWs = "${["/Users", "privateperson", "workspace", "syn-v2"].join("/")}";\n`,
    ];
    for (const content of samples) {
      fs.writeFileSync(injectedPath, content);
      const red = runVerifyArch(repo, ["--only", "no-private-hardcoding"]);
      expect(red.ok).toBe(false);
      expect(red.violations.some((v: { rule: string }) => v.rule === "no-private-hardcoding")).toBe(true);
      fs.rmSync(injectedPath);
      expect(runVerifyArch(repo, ["--only", "no-private-hardcoding"]).ok).toBe(true);
    }
  });

  it("has 0 no-private-hardcoding violations across real src/**", () => {
    const res = runVerifyArch(REPO_ROOT, ["--only", "no-private-hardcoding"]);
    expect(res.ok).toBe(true);
    expect(res.violations).toEqual([]);
  });
});
