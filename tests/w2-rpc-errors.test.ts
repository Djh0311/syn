import {expect,it} from "vitest";
import {rpcFailure} from "../src/kernel/acpRpc";

it.each(["detail", {message:"detail"}, {details:"detail"}])("preserves upstream metadata and redacts secrets across multi-line text", data => {
  const error = rpcFailure("session/prompt", {code:-32603,message:"problem",data});
  expect(error.message).toContain("problem · detail");
  expect(error).toHaveProperty("upstreamData",data);
  expect(rpcFailure("session/prompt",{code:-32000,message:"vision"}).message).toContain("登录已失效");
  const multi = rpcFailure("session/prompt",{code:-32603,data:{details:"Bearer abcdefghijklmnop\nprivate detail"}});
  expect(multi.message).not.toContain("abcdefghijklmnop");
  expect(multi.message).toContain("[REDACTED]\nprivate detail");
});
