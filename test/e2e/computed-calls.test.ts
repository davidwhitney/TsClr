import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("computed method calls", () => {
  it("passes the object as this, evaluating it once", async () => {
    const out = await compileAndRun(`
      const o = { v: 1, m() { return this.v; } };
      let reads = 0;
      function get() { reads++; return o; }
      const k = "m";
      console.log(o["m"](), get()[k](), reads);
      console.log(typeof [][Symbol.iterator]().next);
      class A { v = "a"; hi() { return this.v; } }
      class B extends A { go() { const n = "hi"; return super[n](); } }
      console.log(new B().go());
    `);
    expect(out.trim().split("\n")).toEqual(["1 1 1", "function", "a"]);
  }, 120000);
});
