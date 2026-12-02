import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("named function expressions", () => {
  it("can refer to themselves by name", async () => {
    const out = await compileAndRun(`
      function id(x: any) { return x; }
      const f = function fact(n: number): number { return n < 2 ? 1 : n * fact(n - 1); };
      console.log(f(4), f.name);
      console.log(id(function me() { return typeof me; })());
      console.log(id(function outer() { return id(function () { return typeof outer; })(); })());
      function decl() { return id(function inner() { return typeof inner; })(); }
      console.log(decl());
      const offset = 10;
      console.log(id(function count(n: number): number { return n === 0 ? offset : count(n - 1); })(3));
      const obj = { v: 7, m: function m(again: boolean): number { return again ? m.call(this, false) : this.v; } };
      console.log(obj.m(true));
      console.log(typeof fact);
    `);
    expect(out.trim().split("\n")).toEqual(["24 fact", "function", "function", "function", "10", "7", "undefined"]);
  }, 120000);
});
