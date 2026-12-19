import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import {
  AcpEngine,
  CLEANUP_FAILED_MESSAGE,
  flattenOptionChoices,
  hasAcpPrebakedEffortModelId,
  legacySetModelFallback,
  mergeConfigOptionUpdate,
  mergeConfigOptionUpdateDetailed,
  normalizeConfigOptions,
  normalizeConfigOptionsDetailed,
  projectModelsFromConfigOptions,
  sanitizeAcpModelId,
} from "../acpEngine";

it("keeps prepareConfigOptions deleted and preserves public exports", () => {
  expect("prepareConfigOptions" in AcpEngine.prototype).toBe(false);
  expect(CLEANUP_FAILED_MESSAGE).toBe("上一轮任务没能完全停下来，请稍后点「重试」");
  expect(typeof normalizeConfigOptions).toBe("function");
  expect(typeof normalizeConfigOptionsDetailed).toBe("function");
  expect(typeof flattenOptionChoices).toBe("function");
  expect(typeof mergeConfigOptionUpdate).toBe("function");
  expect(typeof mergeConfigOptionUpdateDetailed).toBe("function");
  expect(typeof hasAcpPrebakedEffortModelId).toBe("function");
  expect(typeof sanitizeAcpModelId).toBe("function");
  expect(typeof legacySetModelFallback).toBe("function");
  expect(typeof projectModelsFromConfigOptions).toBe("function");
});

it("maintains an acyclic import DAG across src/kernel/acpEngine.ts and src/kernel/agent/*", () => {
  const kernelDir = path.resolve(import.meta.dirname, "..");
  const agentDir = path.join(kernelDir, "agent");
  const files = [
    path.join(kernelDir, "acpEngine.ts"),
    ...fs
      .readdirSync(agentDir)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .map((name) => path.join(agentDir, name)),
  ];
  const fileSet = new Set(files);
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    const deps: string[] = [];
    for (const m of src.matchAll(/\bfrom\s+"(\.[^"]+)"/g)) {
      const target = path.resolve(path.dirname(file), m[1]!) + ".ts";
      if (fileSet.has(target)) deps.push(target);
    }
    graph.set(file, deps);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (node: string) => {
    expect(visiting.has(node)).toBe(false);
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dep of graph.get(node) ?? []) visit(dep);
    visiting.delete(node);
    visited.add(node);
  };
  for (const file of files) visit(file);
});
