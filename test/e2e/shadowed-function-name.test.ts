import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("locals that shadow a function name", () => {
  it("read the local, not the function", async () => {
    const out = await compileAndRun(`
      function d(x: number) { var d = 1; return x <= d; }
      function sameName() { var G = { p: 1 }; function e(x: number) { var e = G.p; return x <= e; } return e(0); }
      function sibling() { function g() { return "function"; } function h() { var g = "local"; return g; } return h() + " " + g(); }
      function param() { function g() { return 1; } function h(g: string) { return g; } return h("param") + g(); }
      console.log(d(0));
      console.log(d(2));
      console.log(sameName());
      console.log(sibling());
      console.log(param());
    `);
    expect(out.trim().split(/\r?\n/)).toEqual(["true", "false", "true", "local function", "param1"]);
  });
});
