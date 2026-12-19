import { expect, it } from "vitest";
// @ts-expect-error The standalone CDP probe runs as native JavaScript.
import { refreshEvidence } from "../probes/m5.7/refresh-evidence.mjs";

it("F31: requires a revision advance, a successful write, and a routing read initiated after collection",()=>{
  const origin="http://127.0.0.1:14880";
  const collect={seq:51,requestSeq:21,nextRequestSeq:23,origin,status:200,method:"POST",path:"/api/gateway/plugins/collect",quotaCollection:{revision:6,wrote:true}};
  const routing={seq:52,requestSeq:23,origin,status:200,method:"GET",path:"/api/gateway/routing"};
  expect(refreshEvidence([collect,routing],21,5,6)).toBe(true);
  expect(refreshEvidence([collect,routing],21,6,6)).toBe(false);
  expect(refreshEvidence([collect,routing],21,5,7)).toBe(false);
  expect(refreshEvidence([collect,routing],22,5,6)).toBe(false);
  expect(refreshEvidence([{...collect,quotaCollection:{revision:6,wrote:false}},routing],21,5,6)).toBe(false);
  expect(refreshEvidence([collect,{...routing,requestSeq:20}],21,5,6)).toBe(false);
  expect(refreshEvidence([collect,{...routing,requestSeq:22}],21,5,6)).toBe(false);
  expect(refreshEvidence([collect,{...routing,origin:"http://127.0.0.1:14881"}],21,5,6)).toBe(false);
});
