import assert from "node:assert/strict";
import test from "node:test";
import { planWorkers, resolveEntry } from "./labor-codex.mjs";

const makeProvider = (providerId, count=1) => ({
  providerId, group:"pure_labor", enabled:true,
  keys:Array.from({length:count},(_,i)=>({enabled:true,id:"key-"+(i+1)})),
  models:[{id:"gpt-6-astra",enabled:false},{id:"gpt-6.1-sol",enabled:true}],
});

test("shared model order always takes precedence over provider rank across pure-labor providers",()=>{
  const first = makeProvider("openminds");
  first.models[0].enabled = true;
  const pool=[makeProvider("other"),makeProvider("omniai"),first];
  for (const providers of [pool,pool.slice().reverse()]) {
    const result=planWorkers(providers);
    assert.deepEqual(result.candidates.map(c=>c.label),[
      "openminds:key-1/gpt-6.1-sol","omniai:key-1/gpt-6.1-sol","other:key-1/gpt-6.1-sol","openminds:key-1/gpt-6-astra",
    ]);
  }
});

test("new keys are included, disabled providers, other groups and disabled keys excluded",()=>{
  const jarvis=makeProvider("jarvis",6);
  jarvis.keys[2].enabled=false;
  const result = planWorkers([jarvis,{...makeProvider("off"),enabled:false},{...makeProvider("own"),group:"own"}]);
  assert.deepEqual(result.candidates.map(c=>c.keyId),["key-1","key-4","key-5","key-2","key-6"]);
});

test("a legacy single default entry can only satisfy its synthetic key-1",()=>{
  const legacy={id:"default"};
  const [single]=planWorkers([makeProvider("openminds")]).candidates;
  assert.equal(resolveEntry(single,[legacy]),legacy);
  assert.equal(resolveEntry(single,[]),undefined);
  assert.equal(resolveEntry(single,[{id:"key-2"}]),undefined);
  const [multi]=planWorkers([makeProvider("jarvis",2)]).candidates;
  assert.equal(resolveEntry(multi,[legacy]),undefined);
  assert.equal(resolveEntry(single,[legacy,{id:"key-2"}]),undefined);
  const exact={id:"key-1"};
  assert.equal(resolveEntry(multi,[{id:"key-2"},exact]),exact);
});

test("unsupported models and blocked keys do not count as exhaustion",()=>{
  const one=makeProvider("blocked");
  one.keys[0].skipReason="not eligible";
  const result=planWorkers([one,{...makeProvider("no-model"),models:[]}]);
  assert.deepEqual(result.candidates,[]);
  assert.deepEqual(result.unavailable,["blocked:key-1","no-model"]);
});
