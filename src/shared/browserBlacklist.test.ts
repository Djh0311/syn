import { describe, expect, it } from "vitest";
import {
  checkBrowserCookieDomainPolicy,
  checkBrowserUrlPolicy,
  checkHighRiskActionText,
  detectCaptchaOrTwoFactor,
  isCookieDomainMatchForHost,
  sanitizeSnapshotText,
} from "./browserBlacklist";

describe("browserBlacklist", () => {
  it("blocks forbidden non-http(s) protocols while allowing http, https, and about:blank", () => {
    for (const bad of [
      "file:///etc/passwd",
      "chrome://settings",
      "chrome-extension://abcdefghijklmnop/popup.html",
      "edge://settings/privacy",
      "about:config",
      "javascript:alert(1)",
    ]) {
      const res = checkBrowserUrlPolicy(bad);
      expect(res.allowed, bad).toBe(false);
      expect(res.reason, bad).toBe("forbidden_protocol");
    }

    expect(checkBrowserUrlPolicy("about:blank").allowed).toBe(true);
    expect(checkBrowserUrlPolicy("http://127.0.0.1:3000/test").allowed).toBe(true);
    expect(checkBrowserUrlPolicy("https://example.com/path").allowed).toBe(true);
  });

  it("blocks banking and payment checkout domains as payment_blocked", () => {
    for (const url of [
      "https://www.alipay.com/",
      "https://cashier.alipay.com/standard/lightpay/lightPayCashier.htm",
      "https://pay.weixin.qq.com/index.php/core/home/login",
      "https://www.unionpay.com/",
      "https://checkout.stripe.com/c/pay/cs_test_123",
      "https://checkout.paypal.com/checkoutnow",
      "https://www.icbc.com.cn/icbc/",
      "https://www.chase.com/",
      "https://shop.example.com/checkout",
    ]) {
      const res = checkBrowserUrlPolicy(url);
      expect(res.allowed, url).toBe(false);
      expect(res.reason, url).toBe("payment_blocked");
    }
  });

  it("blocks password manager domains for both navigation and cookie import", () => {
    for (const url of [
      "https://my.1password.com/vaults",
      "https://vault.bitwarden.com/#/vault",
      "https://www.lastpass.com/vault",
      "https://app.dashlane.com/",
      "https://keepass.info/",
      "https://passwords.google.com/",
      "https://www.icloud.com/passwords",
    ]) {
      const navRes = checkBrowserUrlPolicy(url);
      expect(navRes.allowed, url).toBe(false);
      expect(navRes.reason, url).toBe("password_domain_blocked");

      const host = new URL(url).hostname;
      const cookieRes = checkBrowserCookieDomainPolicy(`.${host}`, url);
      expect(cookieRes.allowed, url).toBe(false);
      expect(cookieRes.reason, url).toBe("password_domain_blocked");
    }
  });

  it("explicitly allows cloud consoles, GitHub, and Chinese ops/content portals without false positives", () => {
    for (const url of [
      "https://console.aws.amazon.com/ec2/v2/home",
      "https://console.cloud.google.com/home/dashboard",
      "https://portal.azure.com/",
      "https://dash.cloudflare.com/",
      "https://vercel.com/dashboard",
      "https://github.com/org/repo/pull/42",
      "https://open.feishu.cn/app",
      "https://creator.xiaohongshu.com/publish/publish",
      "https://zhuanlan.zhihu.com/write",
      "https://mp.weixin.qq.com/",
    ]) {
      const res = checkBrowserUrlPolicy(url);
      expect(res.allowed, url).toBe(true);
    }
  });

  it("detects high-risk payment action text and allows normal dev/ops actions", () => {
    for (const danger of ["确认付款 ¥199", "立即支付", "确认转账", "Pay Now", "Confirm Payment", "Place Order"]) {
      const res = checkHighRiskActionText(danger);
      expect(res.blocked, danger).toBe(true);
      expect(res.reason).toBe("payment_blocked");
    }

    for (const safe of ["Save settings", "Merge pull request", "发布文章", "提交评论"]) {
      expect(checkHighRiskActionText(safe).blocked, safe).toBe(false);
    }
  });

  it("detects captcha and two-factor challenges for immediate human handoff", () => {
    expect(
      detectCaptchaOrTwoFactor({
        url: "https://example.com/login",
        markers: ["cf-turnstile"],
      }),
    ).toMatchObject({ detected: true, reason: "captcha" });

    expect(
      detectCaptchaOrTwoFactor({
        text: "请完成安全验证后继续访问",
      }),
    ).toMatchObject({ detected: true, reason: "captcha" });

    expect(
      detectCaptchaOrTwoFactor({
        text: "Two-Factor Authentication: Enter verification code",
        hasOtpInput: true,
      }),
    ).toMatchObject({ detected: true, reason: "two_factor" });

    expect(
      detectCaptchaOrTwoFactor({
        text: "Please enter the verification code from your authenticator app",
        hasOtpInput: false,
        hasVisibleInput: true,
      }),
    ).toMatchObject({ detected: true, reason: "two_factor" });

    expect(
      detectCaptchaOrTwoFactor({
        text: "请输入短信验证码以完成登录",
        hasOtpInput: false,
        hasVisibleInput: true,
      }),
    ).toMatchObject({ detected: true, reason: "two_factor" });
  });

  it("never false-positives on GitHub Settings / AWS IAM / Cloudflare / Zhihu pages mentioning Two-factor authentication without OTP or challenge input", () => {
    for (const sample of [
      {
        url: "https://github.com/settings/security",
        title: "Password and authentication",
        text: "Two-factor authentication adds an additional layer of security to your account.",
        hasOtpInput: false,
        hasVisibleInput: true,
      },
      {
        url: "https://console.aws.amazon.com/iam/home",
        title: "IAM Dashboard",
        text: "Enable Two-factor authentication (2FA) / multi-factor authentication for root user.",
        hasOtpInput: false,
        hasVisibleInput: true,
      },
      {
        url: "https://dash.cloudflare.com/profile/authentication",
        title: "Authentication",
        text: "Two-factor authentication is enabled via authenticator app or backup codes.",
        hasOtpInput: false,
        hasVisibleInput: false,
      },
      {
        url: "https://zhuanlan.zhihu.com/p/123456",
        title: "如何配置 Two-factor authentication 两步验证",
        text: "本文介绍 GitHub Two-factor authentication 与动态口令原理，无需在此输入。示例文案：请输入短信验证码。",
        hasOtpInput: false,
        hasVisibleInput: false,
      },
    ]) {
      expect(detectCaptchaOrTwoFactor(sample), sample.url).toEqual({ detected: false });
    }
  });

  it("redacts secrets and document.cookie references in snapshot text and validates cookie domains", () => {
    const cleaned = sanitizeSnapshotText(
      "token sk-test_1234567890abcdef1234567890 and Cookie: sid=secretvalue123456 and document.cookie",
    );
    expect(cleaned).not.toContain("sk-test_1234567890abcdef1234567890");
    expect(cleaned).not.toContain("secretvalue123456");
    expect(cleaned).not.toContain("document.cookie");

    expect(isCookieDomainMatchForHost(".github.com", "gist.github.com")).toBe(true);
    expect(isCookieDomainMatchForHost("github.com", "github.com")).toBe(true);
    expect(isCookieDomainMatchForHost(".google.com", "github.com")).toBe(false);
  });
});
