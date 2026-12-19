import {
  ERROR_ACTION_LABELS,
  ERROR_CATEGORY_LABELS,
  ERROR_SOURCE_LABELS,
  sanitizeErrorText,
  type ErrorCategory,
  type ErrorEnvelope,
} from "../../shared/protocol";

export interface HumanizedError {
  headline: string;
  guidance: string;
  sourceHint: string;
  retryAfterText?: string;
  hasRawDetails: boolean;
}

function formatRetryAfter(ms?: number): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return undefined;
  const sec = Math.max(1, Math.ceil(ms / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return rem > 0 ? `${min} 分 ${rem} 秒` : `${min} 分钟`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr} 小时 ${remMin} 分钟` : `${hr} 小时`;
}

function looksTechnical(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  if (s.length > 140 || s.includes("\n")) return true;
  if (
    /^(?:ACP\s|Error:|TypeError:|HTTP\s+\d{3}|[{[])/i.test(s) ||
    /\b(?:ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EPIPE|EAI_AGAIN|socket hang up|Internal error|-32\d{3}|status\s+\d{3}|jsonrpc|callId|stack|fetch failed|rate_limit|insufficient_quota|unauthorized|unauthenticated|model_not_found|invalid_type)\b/i.test(
      s,
    )
  ) {
    return true;
  }
  const cjkCount = (s.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return cjkCount === 0 && /[a-zA-Z]{6,}/.test(s);
}

function inferFromRawText(raw: string): { headline: string; guidance: string } | null {
  const s = raw.trim();
  if (!s) return null;
  if (/模型清单尚未完成验证|模型清单探测失败/.test(s)) {
    return {
      headline: "模型清单还没刷新好",
      guidance: "点一下「刷新并重选模型」拉取最新清单，就能继续发消息。",
    };
  }
  if (/不在已验证可用清单|不在\s*Lenny\s*目录|unknown model|model_not_found|无可用账号或已停用/i.test(s)) {
    return {
      headline: "所选模型当前不可用",
      guidance: "刷新模型清单后重新选一个可用模型即可继续。",
    };
  }
  if (/思考档位|unsupported(?: reasoning)? effort|config_option_withdrawn/i.test(s)) {
    return {
      headline: "当前模型不支持这个思考档位",
      guidance: "打开模型菜单换一个思考档位，再重试即可。",
    };
  }
  if (/usage limit|quota|额度(?:已)?(?:用尽|耗尽)|配额(?:已)?(?:用尽|耗尽)|insufficient_quota/i.test(s)) {
    return {
      headline: "当前账号额度已用尽",
      guidance: "去「分流与换号」切一个同源账号，或点击「换智能体交接」继续。",
    };
  }
  if (/(?:oauth|token) (?:expired|revoked)|authenticate|unauthorized|unauthenticated|login expired|尚未登录|登录(?:会话)?已(?:失效|过期)|claude auth login/i.test(s)) {
    return {
      headline: "登录已过期，需要重新授权",
      guidance: "重新完成一次登录后，点重试即可继续对话。",
    };
  }
  if (/429|529|rate[_ -]?limit|too many requests|overloaded|server busy/i.test(s)) {
    return {
      headline: "上游服务暂时拥堵或被限流",
      guidance: "稍等片刻点击重试，或先切换其他账号/模型。",
    };
  }
  if (/ECONNREFUSED|fetch failed|network issue|无法连接|不可达|socket hang up/i.test(s)) {
    return {
      headline: "暂时连不上后台或上游服务",
      guidance: "检查网络和对应机器在线状态后，点重试即可恢复。",
    };
  }
  if (/timeout|timed out|ETIMEDOUT|超时/i.test(s)) {
    return {
      headline: "等待响应超时",
      guidance: "可能是网络波动或单轮处理较久，点重试再试一次。",
    };
  }
  if (/images?\s+can(?:'|’)t\s+answer.*pending\s+question/i.test(s)) {
    return {
      headline: "当前智能体正在等待文字回复问题",
      guidance: "请先用文字回答上方问题，再发送图片或截图。",
    };
  }
  if (/no_candidates|没有可用候选|无可用账号/i.test(s)) {
    return {
      headline: "当前没有可用的候选账号",
      guidance: "去「用量 → 账号」检查账号状态、额度或是否被移出了账号池。",
    };
  }
  return null;
}

function summarizeAllCandidatesFailed(envelope: ErrorEnvelope): { headline: string; guidance: string } {
  const attempts = envelope.attempts ?? [];
  const total = attempts.length;
  if (!total) {
    return {
      headline: "所有候选账号暂时都不可用",
      guidance: "去「查看分流与换号」检查账号状态和额度，或换一个智能体继续。",
    };
  }
  const counts = new Map<ErrorCategory, number>();
  for (const att of attempts) {
    counts.set(att.cause.category, (counts.get(att.cause.category) ?? 0) + 1);
  }
  const dominant = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (dominant === "quota_exhausted") {
    return {
      headline: `已尝试 ${total} 个候选账号，额度均已用尽`,
      guidance: "建议切换其他智能体继续，或等额度重置后再用。",
    };
  }
  if (dominant === "login_expired") {
    return {
      headline: `已尝试 ${total} 个候选账号，登录凭证均已失效`,
      guidance: "请前往「用量 → 账号」重新登录授权后再试。",
    };
  }
  if (dominant === "overloaded") {
    return {
      headline: `已尝试 ${total} 个候选账号，目前都在限流或拥堵`,
      guidance: "稍等片刻后重试，或临时换其他通道模型。",
    };
  }
  return {
    headline: `已尝试 ${total} 个候选账号，均未能成功`,
    guidance: "建议点下方查看分流/换号或换智能体继续；具体每号原因可展开技术详情查看。",
  };
}

function structuredCategoryCopy(
  envelope: ErrorEnvelope,
  retryAfterText?: string,
): { headline: string; guidance: string } | null {
  const envExt = envelope as ErrorEnvelope & { conflictCode?: string; status?: number; code?: string };
  const conflict = envExt.conflictCode ?? envExt.code;
  if (conflict === "THREAD_BUSY") {
    return { headline: "当前对话仍在运行中", guidance: "等待本轮结束，或先插话/停止后再重试。" };
  }
  if (conflict === "FILE_CHANGED_CONFLICT" || conflict === "HASH_CONFLICT") {
    return { headline: "内容刚被其他操作修改", guidance: "请刷新后再核对并保存。" };
  }
  switch (envelope.category) {
    case "quota_exhausted":
      return {
        headline: "当前账号额度已用尽",
        guidance: "可以切换同源其他可用账号，或点击「换智能体交接」接着聊。",
      };
    case "login_expired":
      return {
        headline: "登录凭证已失效",
        guidance: "需要重新登录授权一次，完成后直接点重试即可继续。",
      };
    case "model_missing":
      return {
        headline: "所选模型当前不可用",
        guidance: "刷新模型清单后重新选一个可用模型即可继续。",
      };
    case "unsupported_effort":
      return {
        headline: "当前模型不支持所选思考档位",
        guidance: "在模型菜单里换一个支持的思考程度再试即可。",
      };
    case "unsupported_image":
      return {
        headline: "当前模型不支持图片输入",
        guidance: "移除图片附件，或者换一个支持看图的模型再发送。",
      };
    case "overloaded":
      return {
        headline: "模型服务暂时拥堵",
        guidance: retryAfterText
          ? `上游限流中，约 ${retryAfterText} 后可重试，也可以先换其他账号或模型。`
          : "上游服务并发较高或触发限流，稍等片刻点重试即可。",
      };
    case "timeout":
      return {
        headline: "等待响应超时",
        guidance: "网络波动或本轮处理时间过长，点击重试即可重新发送。",
      };
    case "upstream_refusal":
      return {
        headline: "请求被模型安全策略拦截",
        guidance: "点击「填入输入框修改」调整措辞后再重新发送。",
      };
    case "process_exit":
      return {
        headline: "本地智能体进程意外退出",
        guidance: "点击重试会自动重新拉起进程，之前的对话记录都保留着。",
      };
    case "all_candidates_failed":
      return summarizeAllCandidatesFailed(envelope);
    default:
      return null;
  }
}

export function humanizeError(message: string, envelope?: ErrorEnvelope | null): HumanizedError {
  const safeRaw = sanitizeErrorText(envelope?.redactedText || message).trim()
    .replace(/^Module temporarily busy:\s*(?=[\u3400-\u9fff])/, "");
  const retryAfterText = formatRetryAfter(envelope?.retryAfterMs);
  const sourceHint = envelope ? (ERROR_SOURCE_LABELS[envelope.source] ?? envelope.source) : "";

  if (!envelope) {
    const inferred = inferFromRawText(safeRaw);
    if (inferred) {
      return {
        headline: inferred.headline,
        guidance: inferred.guidance,
        sourceHint: "",
        hasRawDetails: Boolean(safeRaw && safeRaw !== inferred.headline),
      };
    }
    if (!looksTechnical(safeRaw)) {
      return {
        headline: safeRaw || "操作未能完成",
        guidance: "你可以稍后重试，或检查当前连接状态。",
        sourceHint: "",
        hasRawDetails: false,
      };
    }
    return {
      headline: "请求没有成功",
      guidance: "可先重试一次；如需排障可展开查看原始技术详情。",
      sourceHint: "",
      hasRawDetails: Boolean(safeRaw),
    };
  }

  // Prioritize structured ErrorEnvelope fields (category / conflictCode / action / source) before text heuristics (F-077).
  const structured = structuredCategoryCopy(envelope, retryAfterText);
  let headline: string;
  let guidance: string;

  if (structured) {
    headline = structured.headline;
    guidance = structured.guidance;
  } else if (safeRaw && !looksTechnical(safeRaw)) {
    headline = safeRaw;
    guidance = ERROR_ACTION_LABELS[envelope.action] ?? "请检查后重试。";
  } else {
    const rawHint = inferFromRawText(safeRaw);
    if (rawHint) {
      headline = rawHint.headline;
      guidance = rawHint.guidance;
    } else {
      headline =
        envelope.source === "gateway"
          ? "账号网关请求未能完成"
          : envelope.category === "local_error"
            ? "本地执行遇到异常"
            : (ERROR_CATEGORY_LABELS[envelope.category] ?? "请求未能完成");
      guidance = ERROR_ACTION_LABELS[envelope.action] ?? "可先重试；如需排查可展开技术详情。";
    }
  }

  return {
    headline,
    guidance,
    sourceHint,
    retryAfterText,
    hasRawDetails: Boolean(safeRaw || envelope.attempts?.length || envelope.callId),
  };
}

/** Concise plain-Chinese summary for toast / inline alert banners (never dumps raw JSON or RPC stacks). */
export function humanizeToastError(message: string, envelope?: ErrorEnvelope | null): string {
  const h = humanizeError(message, envelope);
  if (!h.guidance || h.headline.length >= 26) return h.headline;
  return `${h.headline}：${h.guidance}`;
}

/**
 * Extracts a short, single-line, non-technical upstream constraint note (e.g. why a specific
 * config option combination was rejected), while filtering out JSON blobs, stack traces, and raw RPC errors.
 */
export function extractConciseReason(envelope?: ErrorEnvelope | null): string | undefined {
  const raw = sanitizeErrorText(envelope?.redactedText ?? "").trim();
  const s = raw.replace(/^ACP\s+\S+\s+failed(?:\s*\([^)]*\))?\s*:\s*/i, "").trim();
  if (!s || s.length > 180 || s.includes("\n")) return undefined;
  if (/^[{[]|^(?:Error:|TypeError:|HTTP\s+\d{3})/i.test(s)) return undefined;
  if (/\b(?:ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EPIPE|EAI_AGAIN|socket hang up|Internal error|-32\d{3}|status\s+\d{3}|jsonrpc|callId|stack|fetch failed|invalid_type)\b/i.test(s)) {
    return undefined;
  }
  return s;
}
