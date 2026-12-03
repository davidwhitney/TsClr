import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("Symbol.iterator on built-ins", () => {
  it("is present on strings, Map, Set and their iterators", async () => {
    const out = await compileAndRun(`
      function take(v: any): string {
        const method = v[Symbol.iterator];
        const it = method.call(v);
        const r: string[] = [];
        for (let s = it.next(); !s.done; s = it.next()) r.push(String(s.value));
        return r.join("|");
      }
      const set = new Set([1, 2]);
      const map = new Map([["k", 3]]);
      console.log(take("a\u{1F600}"));
      console.log(take(set), take(set.values()));
      console.log(take(map), take(map.keys()), take(map.values()));
      let seen = "";
      for (const c of "hi") seen += c;
      for (const x of set) seen += x;
      for (const [k, v] of map) seen += k + v;
      for (const v of map.values()) seen += v;
      console.log(seen);
    `);
    expect(out.trim().split("\n")).toEqual(["a|\u{1F600}", "1|2 1|2", "k,3 k 3", "hi12k33"]);
  }, 120000);
});
