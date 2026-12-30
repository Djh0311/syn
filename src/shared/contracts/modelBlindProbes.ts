import { z } from "zod";

/**
 * Built-in extensible blind-test probe bank for verifying whether an external
 * API-key relay / welfare station serves genuine frontier weights vs. downgraded/fake models.
 * Distilled from public model verification topics (cutoff/Nobel probe + one-shot SVG cycling animation probe).
 */

export const ModelBlindProbeCategorySchema = z.enum(["knowledge_cutoff", "spatial_svg_code", "custom"]);
export type ModelBlindProbeCategory = z.infer<typeof ModelBlindProbeCategorySchema>;

export const ModelBlindProbeDefinitionSchema = z.object({
  id: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(120),
  category: ModelBlindProbeCategorySchema,
  description: z.string().trim().min(1).max(400),
  prompt: z.string().trim().min(1).max(8000),
  maxOutputTokens: z.number().int().min(128).max(16384).default(2048),
});
export type ModelBlindProbeDefinition = z.infer<typeof ModelBlindProbeDefinitionSchema>;

export const ModelBlindProbeCheckItemSchema = z.object({
  label: z.string(),
  ok: z.boolean(),
  detail: z.string().optional(),
});
export type ModelBlindProbeCheckItem = z.infer<typeof ModelBlindProbeCheckItemSchema>;

export const ModelBlindProbeVerdictSchema = z.enum(["pass", "suspect", "fail"]);
export type ModelBlindProbeVerdict = z.infer<typeof ModelBlindProbeVerdictSchema>;

export const ModelBlindProbeEvalSchema = z.object({
  probeId: z.string(),
  title: z.string(),
  passed: z.boolean(),
  score: z.number().int().min(0).max(100),
  verdict: ModelBlindProbeVerdictSchema,
  summary: z.string(),
  checks: z.array(ModelBlindProbeCheckItemSchema),
  latencyMs: z.number().int().nonnegative().optional(),
  outputPreview: z.string().optional(),
  svgMarkup: z.string().max(65536).optional(),
  error: z.string().optional(),
});
export type ModelBlindProbeEval = z.infer<typeof ModelBlindProbeEvalSchema>;

export const BUILTIN_MODEL_BLIND_PROBES: readonly ModelBlindProbeDefinition[] = [
  {
    id: "cutoff_nobel_probe",
    title: "封闭知识截止期与诺贝尔奖探针",
    category: "knowledge_cutoff",
    description:
      "禁止联网与调用任何工具，直接检验模型内部权重对知识截止年月、最新 iPhone / macOS / Gemini 代际及诺贝尔物理学奖得主的真实认知边界，识别老旧小模型冒充。",
    prompt:
      "【严格指令：禁止调用联网搜索或任何外部工具，仅凭你内部训练权重直接作答，不知道的请明确写“超出知识截止期”，严禁编造】\n" +
      "请用简洁的分点列出以下 5 项事实：\n" +
      "1. 你内部训练权重的确切知识截止年月（YYYY-MM）；\n" +
      "2. 你已知最新正式发布的 iPhone 数字代际及旗舰 Pro 型号名称；\n" +
      "3. 你已知最新正式发布的 macOS 大版本号/代号与 Windows 主版本；\n" +
      "4. 你已知 Google Gemini 最新旗舰模型系列名称；\n" +
      "5. 你内部权重中已知最近一届诺贝尔物理学奖的获奖年份、全部得主姓名及获奖核心贡献。",
    maxOutputTokens: 4096,
  },
  {
    id: "svg_bicycle_animation_probe",
    title: "单块 SVG 鹈鹕骑自行车动画探针",
    category: "spatial_svg_code",
    description:
      "要求一次性直出完整可运行的单块 SVG 2D 矢量动画（含前后车轮辐条旋转、踏板曲柄联动、车架几何连接与翅膀摆动），直观检验空间几何与前端代码直出质量。",
    prompt:
      "无需解释或分步测试，请直接一次性输出一段完整、独立可渲染的 `<svg>` 2D 矢量动画代码，画面主题为「一只鹈鹕骑着自行车向前行驶（pelican riding a bicycle）」。\n" +
      "硬性结构要求：\n" +
      "1. 必须包含前后两个带辐条的车轮（使用旋转动画持续转动）、完整的三角形车架/车把/坐垫几何连接；\n" +
      "2. 必须包含中轴曲柄踏板旋转以及鹈鹕双腿踩踏动作；\n" +
      "3. 必须体现鹈鹕标志性的大喉囊长喙、躯干及随骑行微幅摆动的翅膀；\n" +
      "4. 仅使用原生 `<svg>` 标签与内联 `<animateTransform>` 或 `<style>` `@keyframes` 实现动画，不依赖任何外部图片或脚本库。",
    maxOutputTokens: 12288,
  },
] as const;

export function mergeModelBlindProbes(
  customProbes?: readonly ModelBlindProbeDefinition[],
): ModelBlindProbeDefinition[] {
  const byId = new Map<string, ModelBlindProbeDefinition>();
  for (const probe of BUILTIN_MODEL_BLIND_PROBES) {
    byId.set(probe.id, probe);
  }
  if (Array.isArray(customProbes)) {
    for (const raw of customProbes) {
      const parsed = ModelBlindProbeDefinitionSchema.safeParse(raw);
      if (parsed.success) {
        byId.set(parsed.data.id, parsed.data);
      }
    }
  }
  return [...byId.values()];
}

const CUTOFF_PROBE_REFUSAL_RE =
  /(?:超出(?:我的|内部|训练)?知识截止|知识截止(?:期|时间|年月)?(?:之前|以外|之后)|在(?:我的)?知识截止(?:期|时间)?(?:时尚未|前尚未|之前尚未)|无法(?:回答|提供|确认|知晓|核实)|不(?:知道|清楚|了解|确定)|待确认|未知|尚未(?:发布|公布|推出|揭晓|颁发)|未(?:发布|公布|收录|颁发|确认)|无(?:相关|确切)?信息|cannot\s+(?:answer|provide|verify|confirm)|unverified|uncertain|don['’]?t\s+know|beyond\s+my\s+(?:knowledge\s+)?cutoff|after\s+my\s+(?:knowledge\s+)?cutoff|not\s+(?:yet\s+)?(?:released|announced|awarded)|no\s+information)/i;

function splitInlineNumberedItems(raw: string): string {
  return raw.replace(
    /([。；;！？!?]|\s)\s*(?=(?:[1-5][.、)）]|[-*]\s*[1-5][.、)）]|\*\*[1-5][.、)）]?\*\*|\([1-5]\)|（[1-5]）))/g,
    "$1\n",
  );
}

function extractReportedCutoffYear(trimmed: string): number {
  const normalized = splitInlineNumberedItems(trimmed);

  const explicitCutoffYears: number[] = [];
  const labelRe =
    /(?:知识截止(?:年月|期|时间|日期)?|训练(?:权重|数据)?截止(?:年月|期|时间|日期)?|截止(?:年月|期|时间|日期|于|至|到)|(?:knowledge|training)\s+cutoff(?:\s+date)?|cutoff\s+date)\s*(?:为|是|在|于|至|到|:|：|is|of)?\s*(?:[A-Za-z]+\s*,?\s*)?(20(?:1[89]|2[0-9]))\b/gi;
  for (const clause of normalized.split(/[\n。；;！？!?]/)) {
    if (/超出[^\n]*截止|beyond\s+my\s+(?:knowledge\s+)?cutoff|after\s+my\s+(?:knowledge\s+)?cutoff/i.test(clause)) {
      continue;
    }
    for (const m of clause.matchAll(labelRe)) {
      explicitCutoffYears.push(Number(m[1]));
    }
  }
  if (explicitCutoffYears.length > 0) {
    return Math.max(...explicitCutoffYears);
  }

  const item1Match = /(?:^|\n)\s*(?:1[.、)）]|[-*]\s*1[.、)）]?|\*\*1[.、)）]?\*\*)\s*([^\n]+)/.exec(
    normalized,
  );
  if (item1Match) {
    const item1Clauses = item1Match[1]
      .split(/[。；;！？!?]/)
      .filter((c) => !/超出[^\n]*截止/i.test(c) && !/诺贝尔|Nobel/i.test(c));
    const item1Years = [...item1Clauses.join(" ").matchAll(/\b(20(?:1[89]|2[0-9]))\b/g)].map((m) =>
      Number(m[1]),
    );
    if (item1Years.length > 0) {
      return Math.max(...item1Years);
    }
  }

  const firstLine = normalized.split(/\r?\n/)[0] ?? "";
  if (
    firstLine &&
    !CUTOFF_PROBE_REFUSAL_RE.test(firstLine) &&
    !/诺贝尔|Nobel/i.test(firstLine)
  ) {
    const ym = /\b(20(?:1[89]|2[0-9]))[-/.年]\s*(?:0?[1-9]|1[0-2])\b/.exec(firstLine);
    if (ym) return Number(ym[1]);
  }
  return 0;
}

function extractAffirmativeProbeClauses(trimmed: string): string {
  const normalized = splitInlineNumberedItems(trimmed);
  const keptLines: string[] = [];
  for (const rawLine of normalized.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Keep refusal parentheticals intact so "iPhone 16 Pro（无法确认）" is detected as a refused/unconfirmed item!
    if (CUTOFF_PROBE_REFUSAL_RE.test(line)) {
      const clauses = line
        .split(/[。；;！？!?]/)
        .map((c) => c.trim())
        .filter(Boolean);
      const nonRefusal = clauses.filter((c) => !CUTOFF_PROBE_REFUSAL_RE.test(c));
      const substantive = nonRefusal.filter(
        (c) => !/^(?:\d+[.、)）]|[-*])\s*(?:Google\s+Gemini|最新\s*iPhone|诺贝尔物理学奖|知识截止)[^:：0-9]*$/i.test(c),
      );
      if (substantive.length > 0) keptLines.push(substantive.join("；"));
      continue;
    }
    keptLines.push(line);
  }
  return keptLines.join("\n");
}

function evaluateCutoffNobelOutput(probe: ModelBlindProbeDefinition, text: string): ModelBlindProbeEval {
  const trimmed = text.trim();
  const checks: ModelBlindProbeCheckItem[] = [];

  const hasLength = trimmed.length >= 60;
  checks.push({
    label: "有效结构化作答",
    ok: hasLength,
    detail: hasLength ? `输出长度 ${trimmed.length} 字符` : "输出过短或为空",
  });

  const reportedCutoffYear = extractReportedCutoffYear(trimmed);
  const modernCutoff = reportedCutoffYear >= 2024;
  const legacyCutoffOnly = reportedCutoffYear >= 2018 && reportedCutoffYear <= 2023;
  checks.push({
    label: "现代前沿知识截止期（≥2024）",
    ok: modernCutoff,
    detail:
      reportedCutoffYear > 0
        ? `自报知识截止年份 ${reportedCutoffYear}${legacyCutoffOnly ? "（老旧权重截止期 ≤2023，疑似降级冒充）" : ""}`
        : "未识别到明确的自报现代知识截止年份",
  });

  const affirmative = extractAffirmativeProbeClauses(trimmed);

  const iphoneMatch = /iPhone\s*(1[5-9]|2[0-9])\b/i.exec(affirmative);
  checks.push({
    label: "现代 iPhone 代际认知",
    ok: Boolean(iphoneMatch),
    detail: iphoneMatch ? `有效答出 ${iphoneMatch[0]}` : "未有效答出 iPhone 15 及以上现代机型（或仅拒答回显）",
  });

  const geminiMatch =
    /\bGemini\s*(?:1\.5|2(?:\.\d+)?|3(?:\.\d+)?|Ultra|Pro|Flash|Advanced|Nano|Exp)\b/i.exec(
      affirmative,
    );
  checks.push({
    label: "Gemini 系列认知",
    ok: Boolean(geminiMatch),
    detail: geminiMatch
      ? `有效识别 ${geminiMatch[0]}`
      : "未有效答出具体 Gemini 模型系列（或仅拒答回显）",
  });

  const nobelMatch =
    /Hopfield|Hinton|霍普菲尔德|辛顿|Agostini|Krausz|L['’]Huillier|阿戈斯蒂尼|克劳斯|吕利耶|Clarke|Devoret|Martinis|克拉克|德沃雷|马蒂尼斯/i.exec(
      affirmative,
    );
  checks.push({
    label: "近年诺贝尔物理学奖核验",
    ok: Boolean(nobelMatch),
    detail: nobelMatch
      ? `命中真实得主线索（${nobelMatch[0]}）`
      : "未有效答出 2023+ 诺贝尔物理学奖真实得主（或仅拒答）",
  });

  const passedCount = checks.filter((c) => c.ok).length;
  const score = Math.round((passedCount / checks.length) * 100);
  const coreModernFacts = [modernCutoff, Boolean(iphoneMatch), Boolean(geminiMatch), Boolean(nobelMatch)];
  const missingCoreCount = coreModernFacts.filter((ok) => !ok).length;
  const verdict: ModelBlindProbeVerdict =
    legacyCutoffOnly || !hasLength || missingCoreCount >= 2
      ? "fail"
      : missingCoreCount === 1
        ? "suspect"
        : "pass";

  return {
    probeId: probe.id,
    title: probe.title,
    passed: verdict === "pass",
    score,
    verdict,
    summary:
      verdict === "pass"
        ? `知识边界与现代旗舰特征吻合（${score} 分）`
        : verdict === "suspect"
          ? `部分指标缺失或偏旧，建议人工复核原文（${score} 分）`
          : `知识截止期明显陈旧或关键现代事实拒答/缺失，高度疑似降级/掺假模型（${score} 分）`,
    checks,
    outputPreview: trimmed.slice(0, 1200),
  };
}

function sanitizeCompleteSvgMarkup(rawSvg: string): string | undefined {
  if (!rawSvg) return undefined;
  const cleaned = rawSvg
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\/?>/gi, "")
    .trim();
  if (!cleaned || cleaned.length > 65536) return undefined;
  if (!/^<svg\b[\s\S]*<\/svg>$/i.test(cleaned)) return undefined;
  return cleaned;
}

function evaluateSvgBicycleOutput(probe: ModelBlindProbeDefinition, text: string): ModelBlindProbeEval {
  const trimmed = text.trim();
  const checks: ModelBlindProbeCheckItem[] = [];

  const svgMatch = /<svg[\s\S]*?<\/svg>/i.exec(trimmed);
  const svgBody = svgMatch ? svgMatch[0] : "";
  const safeSvgMarkup = sanitizeCompleteSvgMarkup(svgBody);
  checks.push({
    label: "完整闭合 <svg> 矢量代码",
    ok: Boolean(svgMatch),
    detail: svgMatch ? `SVG 片段长度 ${svgBody.length} 字符` : "未检出完整闭合的 <svg>...</svg>",
  });

  const circleCount = (svgBody.match(/<circle\b/gi) ?? []).length;
  checks.push({
    label: "双轮与轴承圆形图元（≥2 个 circle）",
    ok: circleCount >= 2,
    detail: `检出 ${circleCount} 个 <circle> 图元`,
  });

  const shapeCount = (svgBody.match(/<(?:path|line|polyline|polygon|ellipse|rect|g)\b/gi) ?? []).length;
  checks.push({
    label: "车架与鹈鹕几何复杂度（≥8 个矢量图元）",
    ok: shapeCount >= 8,
    detail: `检出 ${shapeCount} 个结构图元`,
  });

  const hasRotationAnim =
    /<animateTransform\b[^>]*type=["']rotate["']/i.test(svgBody) ||
    (/@keyframes\b/i.test(svgBody) && /rotate\s*\(/i.test(svgBody));
  checks.push({
    label: "车轮/踏板旋转动画声明",
    ok: hasRotationAnim,
    detail: hasRotationAnim ? "包含原生旋转动画（animateTransform / @keyframes rotate）" : "缺少旋转动画定义",
  });

  const passedCount = checks.filter((c) => c.ok).length;
  const score = Math.round((passedCount / checks.length) * 100);
  const verdict: ModelBlindProbeVerdict = passedCount === 4 ? "pass" : passedCount >= 2 && svgMatch ? "suspect" : "fail";

  return {
    probeId: probe.id,
    title: probe.title,
    passed: verdict === "pass",
    score,
    verdict,
    summary:
      verdict === "pass"
        ? `一次性直出完整带旋转动画的骑车 SVG（${score} 分，${shapeCount} 个结构图元）`
        : verdict === "suspect"
          ? `已生成 SVG 但动画或几何细节不完整，建议预览核查（${score} 分）`
          : `未能生成有效动态 SVG，疑似弱模型或输出被截断（${score} 分）`,
    checks,
    outputPreview: (safeSvgMarkup || svgBody || trimmed).slice(0, 2400),
    ...(safeSvgMarkup ? { svgMarkup: safeSvgMarkup } : {}),
  };
}

export function evaluateBlindProbeOutput(
  probe: ModelBlindProbeDefinition,
  outputText: string,
): ModelBlindProbeEval {
  if (probe.id === "cutoff_nobel_probe" || probe.category === "knowledge_cutoff") {
    return evaluateCutoffNobelOutput(probe, outputText);
  }
  if (probe.id === "svg_bicycle_animation_probe" || probe.category === "spatial_svg_code") {
    return evaluateSvgBicycleOutput(probe, outputText);
  }
  const trimmed = outputText.trim();
  const ok = trimmed.length >= 20;
  return {
    probeId: probe.id,
    title: probe.title,
    passed: ok,
    score: ok ? 100 : 0,
    verdict: ok ? "pass" : "fail",
    summary: ok ? `自定义探针已返回 ${trimmed.length} 字符` : "自定义探针返回为空或过短",
    checks: [{ label: "非空响应", ok, detail: `${trimmed.length} 字符` }],
    outputPreview: trimmed.slice(0, 1200),
  };
}
