import { vi } from "vitest";

export function ensureTestStorage() {
  if (typeof globalThis.localStorage?.clear === "function") return;
  const data=new Map<string,string>();
  const storage: Storage = {
    get length() { return data.size; },
    clear:()=>data.clear(),
    getItem:key=>data.get(String(key)) ?? null,
    key:index=>Array.from(data.keys())[index] ?? null,
    removeItem:key=>{data.delete(String(key));},
    setItem:(key,value)=>{data.set(String(key),String(value));},
  };
  vi.stubGlobal("localStorage",storage);
}
