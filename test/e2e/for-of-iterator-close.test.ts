import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("for-of iterator closing", () => {
  it("calls return() when the loop is left early", async () => {
    const out = await compileAndRun(`
      function make(label: string): any {
        let i = 0;
        const it: any = {
          next: function () { i = i + 1; return { value: i, done: i > 3 }; },
          return: function () { console.log(label + " closed"); return { done: true }; },
        };
        const o: any = {};
        o[Symbol.iterator] = function () { return it; };
        return o;
      }
      for (const a of make("break")) { break; }
      function early(): any { for (const b of make("return")) { return b; } }
      console.log(early());
      try { for (const c of make("throw")) { throw new Error("boom"); } } catch (e: any) { console.log(e.message); }
      for (let k = 0; k < 1; k++) { }
      outer: for (let k = 0; k < 1; k++) { for (const d of make("outer continue")) { continue outer; } }
      let sum = 0;
      for (const f of make("normal")) { if (f === 1) { continue; } sum += f; }
      console.log(sum);
      function nested(): string {
        let seen = "";
        for (const x of [1, 2]) { for (const y of make("inner")) { seen += x + ":" + y + " "; break; } }
        return seen.trim();
      }
      console.log(nested());
    `);
    expect(out.trim().split(/\r?\n/)).toEqual([
      "break closed",
      "return closed", "1",
      "throw closed", "boom",
      "outer continue closed",
      "5",
      "inner closed", "inner closed", "1:1 2:1",
    ]);
  });
});
