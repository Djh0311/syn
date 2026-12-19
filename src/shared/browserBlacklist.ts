import { redactSecrets } from "./redaction";
import type { BrowserHumanRequiredReason } from "./contracts/browser";

export interface BrowserPolicyCheckResult {
  allowed: boolean;
  reason?: BrowserHumanRequiredReason;
  detail?: string;
  normalizedUrl?: string;
  hostname?: string;
}

export interface HighRiskActionCheckResult {
  blocked: boolean;
  reason?: "payment_blocked";
  matched?: string;
  detail?: string;
}

export interface CaptchaTwoFactorSignals {
  url?: string;
  title?: string;
  text?: string;
  markers?: string[];
  hasPasswordInput?: boolean;
  hasOtpInput?: boolean;
  hasVisibleInput?: boolean;
}

export interface CaptchaTwoFactorResult {
  detected: boolean;
  reason?: "captcha" | "two_factor";
  detail?: string;
  marker?: string;
}

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

const SAFE_DEV_AND_OPS_DOMAINS = [
  "aws.amazon.com",
  "cloud.google.com",
  "portal.azure.com",
  "azure.microsoft.com",
  "cloudflare.com",
  "vercel.com",
  "github.com",
  "gitlab.com",
  "feishu.cn",
  "larksuite.com",
  "xiaohongshu.com",
  "zhihu.com",
  "mp.weixin.qq.com",
  "netlify.com",
  "supabase.com",
  "npmjs.com",
  "pypi.org",
  "docs.stripe.com",
  "dashboard.stripe.com",
  "developer.paypal.com",
];

const PAYMENT_EXACT_OR_SUFFIX_DOMAINS = [
  "alipay.com",
  "alipay.com.cn",
  "alipayplus.com",
  "antfin.com",
  "pay.weixin.qq.com",
  "tenpay.com",
  "pay.qq.com",
  "unionpay.com",
  "95516.com",
  "checkout.stripe.com",
  "buy.stripe.com",
  "pay.stripe.com",
  "checkout.paypal.com",
  "www.paypal.com",
  "paypal.com",
  "pay.google.com",
  "checkout.shopify.com",
  "applepay.apple.com",
  "pay.taobao.com",
  "icbc.com.cn",
  "ccb.com",
  "boc.cn",
  "abchina.com",
  "bankcomm.com",
  "cmbchina.com",
  "spdb.com.cn",
  "cib.com.cn",
  "citicbank.com",
  "cebbank.com",
  "cmbc.com.cn",
  "psbc.com",
  "cgbchina.com.cn",
  "hxb.com.cn",
  "bank.pingan.com",
  "ebank.pingan.com",
  "mybank.cn",
  "hsbc.com",
  "hsbc.com.cn",
  "chase.com",
  "bankofamerica.com",
  "wellsfargo.com",
  "citibank.com",
  "citi.com",
  "capitalone.com",
  "americanexpress.com",
];

const PAYMENT_SUBDOMAIN_PREFIX_RE = /^(?:pay|cashier|checkout|epay|ebank|onlinebank|netbank)\./i;
const PAYMENT_PATH_RE = /(?:^|\/)(?:checkout|checkoutnow|cashier|pay(?:ment)?\/confirm|order\/pay|v1\/checkout|cgi-bin\/webscr)(?:\/|$)/i;

const PASSWORD_MANAGER_DOMAINS = [
  "1password.com",
  "1password.eu",
  "1password.ca",
  "bitwarden.com",
  "bitwarden.eu",
  "lastpass.com",
  "dashlane.com",
  "keepass.info",
  "keepassxc.org",
  "nordpass.com",
  "roboform.com",
  "enpass.io",
  "keepersecurity.com",
  "keepersecurity.eu",
  "passwords.google.com",
  "passwords.apple.com",
  "pass.proton.me",
];

const ZH_HIGH_RISK_ACTION_SOURCE =
  "(?:确认付款|立即支付|确认支付|立即付款|去支付|确认转账|立即转账|提交订单并支付|确认扣款|立即扣款|付款并提交|授权扣款)";
const EN_HIGH_RISK_ACTION_SOURCE =
  "\\b(?:pay\\s+now|confirm\\s+payment|place\\s+order|complete\\s+purchase|submit\\s+payment|authorize\\s+payment|confirm\\s+transfer|wire\\s+transfer|checkout\\s*(?:&|and)\\s*pay)\\b";

export const HIGH_RISK_ACTION_PATTERN_SOURCE = `(?:${ZH_HIGH_RISK_ACTION_SOURCE}|${EN_HIGH_RISK_ACTION_SOURCE})`;

const HIGH_RISK_ACTION_PATTERNS: Array<{ label: string; re: RegExp }> = [
  {
    label: "zh_payment_action",
    re: new RegExp(ZH_HIGH_RISK_ACTION_SOURCE),
  },
  {
    label: "en_payment_action",
    re: new RegExp(EN_HIGH_RISK_ACTION_SOURCE, "i"),
  },
];

const HIGH_RISK_ACTION_COMBINED_RE = new RegExp(HIGH_RISK_ACTION_PATTERN_SOURCE, "i");

const CAPTCHA_MARKER_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "turnstile", re: /cf-turnstile|challenges\.cloudflare\.com/i },
  { label: "recaptcha", re: /g-recaptcha|google\.com\/recaptcha|recaptcha\/api/i },
  { label: "hcaptcha", re: /h-captcha|hcaptcha\.com/i },
  { label: "geetest", re: /geetest|gt_popup|极验/i },
  { label: "arkose", re: /funcaptcha|arkoselabs/i },
  { label: "captcha_widget", re: /captcha[-_]?(?:box|img|input|challenge|container|iframe)/i },
];

const CAPTCHA_TEXT_PATTERNS: Array<{ label: string; re: RegExp }> = [
  {
    label: "human_verify_prompt",
    re: /(?:verify\s+you\s+are\s+human|i(?:'|’)m\s+not\s+a\s+robot|complete\s+the\s+security\s+check)/i,
  },
  {
    label: "zh_captcha_prompt",
    re: /(?:请完成安全验证|图形验证码|滑动滑块|拖动滑块|人机验证|点击图中|安全校验)/,
  },
];

const TWO_FACTOR_TEXT_PATTERNS: Array<{ label: string; re: RegExp }> = [
  {
    label: "en_2fa",
    re: /\b(?:two[- ]factor\s+authentication|2fa\s+code|enter\s+(?:the\s+)?verification\s+code|one[- ]time\s+password|authenticator\s+app)\b/i,
  },
  {
    label: "zh_2fa",
    re: /(?:两步验证|双重验证|二次验证|请输入(?:短信|邮箱|动态)?验证码|动态口令)/,
  },
];

const EXPLICIT_2FA_CHALLENGE_PATTERNS: Array<{ label: string; re: RegExp }> = [
  {
    label: "en_2fa_challenge",
    re: /\b(?:enter\s+(?:the\s+|your\s+)?(?:verification|security|2fa|two[- ]factor|one[- ]time|otp|totp|auth(?:entication)?)\s+code|enter\s+(?:the\s+)?\d[- ]digit\s+code|input\s+(?:the\s+)?(?:verification|2fa|otp)\s+code)\b/i,
  },
  {
    label: "zh_2fa_challenge",
    re: /(?:请输入(?:短信|邮箱|动态|手机|两步|双因素)?验证码|输入(?:短信|邮箱|动态)?验证码|请输入动态口令)/,
  },
];

function normalizeHost(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
}

function matchesDomainList(host: string, domains: readonly string[]): boolean {
  const clean = normalizeHost(host);
  if (!clean) return false;
  return domains.some((domain) => clean === domain || clean.endsWith(`.${domain}`));
}

export function isCookieDomainMatchForHost(cookieDomain: string, targetHost: string): boolean {
  const host = normalizeHost(targetHost);
  const raw = cookieDomain.trim().toLowerCase();
  if (!host || !raw) return false;
  if (raw.startsWith(".")) {
    const base = normalizeHost(raw);
    return Boolean(base) && (host === base || host.endsWith(`.${base}`));
  }
  return host === raw || host.endsWith(`.${raw}`);
}

export function checkBrowserUrlPolicy(rawUrl: string): BrowserPolicyCheckResult {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    return { allowed: false, reason: "forbidden_protocol", detail: "URL 不能为空" };
  }
  if (/^about:blank$/i.test(trimmed)) {
    return { allowed: true, normalizedUrl: "about:blank", hostname: "" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      allowed: false,
      reason: "forbidden_protocol",
      detail: `无效 URL 或缺少协议头：${trimmed.slice(0, 120)}`,
    };
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return {
      allowed: false,
      reason: "forbidden_protocol",
      detail: `禁止访问协议 ${parsed.protocol}，仅放行 http://、https:// 与 about:blank`,
    };
  }

  const host = normalizeHost(parsed.hostname);
  const pathname = parsed.pathname || "/";
  const isSafePortal = matchesDomainList(host, SAFE_DEV_AND_OPS_DOMAINS);

  if (
    matchesDomainList(host, PASSWORD_MANAGER_DOMAINS) ||
    (matchesDomainList(host, ["icloud.com"]) && /^\/passwords(?:\/|$)/i.test(pathname)) ||
    (matchesDomainList(host, ["proton.me"]) && /^\/pass(?:\/|$)/i.test(pathname))
  ) {
    return {
      allowed: false,
      reason: "password_domain_blocked",
      detail: `密码管理器域受保护，禁止 AI 操控或导入 Cookie：${host}`,
      normalizedUrl: parsed.href,
      hostname: host,
    };
  }

  if (!isSafePortal) {
    if (
      matchesDomainList(host, PAYMENT_EXACT_OR_SUFFIX_DOMAINS) ||
      PAYMENT_SUBDOMAIN_PREFIX_RE.test(host) ||
      PAYMENT_PATH_RE.test(pathname)
    ) {
      return {
        allowed: false,
        reason: "payment_blocked",
        detail: `网银或支付结算页面受保护，已拦截并转交人工接管：${host}${pathname}`,
        normalizedUrl: parsed.href,
        hostname: host,
      };
    }
  }

  return {
    allowed: true,
    normalizedUrl: parsed.href,
    hostname: host,
  };
}

export function checkBrowserCookieDomainPolicy(domain: string, url: string): BrowserPolicyCheckResult {
  const trimmedUrl = typeof url === "string" ? url.trim() : "";
  if (/^about:/i.test(trimmedUrl)) {
    return {
      allowed: false,
      reason: "forbidden_protocol",
      detail: "Cookie 导入仅支持 http:// 或 https:// 站点",
    };
  }

  const urlPolicy = checkBrowserUrlPolicy(trimmedUrl);
  if (!urlPolicy.allowed) {
    return urlPolicy;
  }

  const cleanCookieDomain = normalizeHost(domain);
  if (!cleanCookieDomain) {
    return {
      allowed: false,
      reason: "forbidden_protocol",
      detail: "Cookie domain 不能为空",
    };
  }

  if (matchesDomainList(cleanCookieDomain, PASSWORD_MANAGER_DOMAINS)) {
    return {
      allowed: false,
      reason: "password_domain_blocked",
      detail: `禁止导入密码管理器域 Cookie：${cleanCookieDomain}`,
      hostname: cleanCookieDomain,
    };
  }

  if (
    !matchesDomainList(cleanCookieDomain, SAFE_DEV_AND_OPS_DOMAINS) &&
    (matchesDomainList(cleanCookieDomain, PAYMENT_EXACT_OR_SUFFIX_DOMAINS) ||
      PAYMENT_SUBDOMAIN_PREFIX_RE.test(cleanCookieDomain))
  ) {
    return {
      allowed: false,
      reason: "payment_blocked",
      detail: `禁止导入网银或支付域 Cookie：${cleanCookieDomain}`,
      hostname: cleanCookieDomain,
    };
  }

  return {
    allowed: true,
    normalizedUrl: urlPolicy.normalizedUrl,
    hostname: urlPolicy.hostname,
  };
}

export function isHighRiskActionLabel(text: string): boolean {
  const content = typeof text === "string" ? text.trim() : "";
  if (!content) return false;
  return HIGH_RISK_ACTION_COMBINED_RE.test(content);
}

export function checkHighRiskActionText(text: string): HighRiskActionCheckResult {
  const content = typeof text === "string" ? text.trim() : "";
  if (!content) return { blocked: false };
  for (const rule of HIGH_RISK_ACTION_PATTERNS) {
    const match = rule.re.exec(content);
    if (match) {
      return {
        blocked: true,
        reason: "payment_blocked",
        matched: match[0],
        detail: `检测到高危支付/转账动作「${match[0]}」，已拦截并转交人工确认`,
      };
    }
  }
  return { blocked: false };
}

export function detectCaptchaOrTwoFactor(signals: CaptchaTwoFactorSignals): CaptchaTwoFactorResult {
  const markerText = Array.isArray(signals.markers) ? signals.markers.join(" ") : "";
  const urlText = typeof signals.url === "string" ? signals.url : "";
  const titleText = typeof signals.title === "string" ? signals.title : "";
  const bodyText = typeof signals.text === "string" ? signals.text : "";

  const structuralText = `${urlText}\n${markerText}`;
  for (const pattern of CAPTCHA_MARKER_PATTERNS) {
    const m = pattern.re.exec(structuralText);
    if (m) {
      return {
        detected: true,
        reason: "captcha",
        marker: m[0],
        detail: `检测到验证码组件（${pattern.label}），已停止自动操作并转人工处理`,
      };
    }
  }

  const visibleText = `${titleText}\n${bodyText}`;
  for (const pattern of CAPTCHA_TEXT_PATTERNS) {
    const m = pattern.re.exec(visibleText);
    if (m) {
      return {
        detected: true,
        reason: "captcha",
        marker: m[0],
        detail: `检测到人机验证提示「${m[0]}」，已停止自动操作并转人工处理`,
      };
    }
  }

  if (signals.hasOtpInput === true) {
    let matchedMarker = "otp_input";
    for (const pattern of TWO_FACTOR_TEXT_PATTERNS) {
      const m = pattern.re.exec(visibleText);
      if (m) {
        matchedMarker = m[0];
        break;
      }
    }
    return {
      detected: true,
      reason: "two_factor",
      marker: matchedMarker,
      detail: `检测到二次验证（2FA）提示「${matchedMarker}」，已停止自动操作并转人工处理`,
    };
  }

  if (signals.hasVisibleInput === true) {
    for (const pattern of EXPLICIT_2FA_CHALLENGE_PATTERNS) {
      const m = pattern.re.exec(visibleText);
      if (m) {
        return {
          detected: true,
          reason: "two_factor",
          marker: m[0],
          detail: `检测到二次验证（2FA）提示「${m[0]}」，已停止自动操作并转人工处理`,
        };
      }
    }
  }

  return { detected: false };
}

export function sanitizeSnapshotText(text: string, maxLength = 4000): string {
  if (typeof text !== "string" || !text) return "";
  const redacted = redactSecrets(text)
    .replace(/\bdocument\.cookie\b/gi, "[REDACTED_COOKIE_REF]")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (redacted.length <= maxLength) return redacted;
  return `${redacted.slice(0, Math.max(0, maxLength - 3))}...`;
}
