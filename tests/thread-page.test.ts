import { expect, it } from "vitest";
import { threadPage } from "../src/kernel/modules/conversations";
import { computeTranscriptDigest, type TranscriptItem } from "../src/shared/protocol";

it("paginates stable item ids and preserves the full unparameterized response", () => {
  const items = ["a","b","c"].map(itemId => ({itemId, type:"user", text:itemId})) as TranscriptItem[];
  const page = (query:string) => threadPage(items,new URLSearchParams(query));
  expect(page("")).toEqual({items});
  expect(page("tail=2")).toEqual({
    items:items.slice(1),
    totalItems:3,
    hasMoreBefore:true,
    oldestItemId:"b",
    prefixDigest:computeTranscriptDigest(items.slice(0,1)),
  });
  expect(page("tail=2&beforeItemId=b")).toMatchObject({items:items.slice(0,1),hasMoreBefore:false});
  expect(page("tail=2&beforeItemId=a").items).toEqual([]);
  expect(() => page("tail=1&beforeItemId=absent")).toThrow();
  for (const query of ["tail=0","tail=1.5","beforeItemId=a"]) expect(() => page(query)).toThrow();
});
