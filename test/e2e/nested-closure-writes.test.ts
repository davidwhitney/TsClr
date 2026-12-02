import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("writes to variables captured through several function levels", () => {
  it("are seen by the owner and sibling functions", async () => {
    const out = await compileAndRun(`
      function declarations() { var t = "unset"; function read() { return t; } function mid() { (function () { t = "set"; })(); } mid(); return read(); }
      function returned() { var t = "unset"; function read() { return t; } var w = function () { return function () { t = "set"; }; }; w()(); return read(); }
      function threeLevels() { var n = 0; function a() { function b() { function c() { n = n + 1; } c(); c(); } b(); } a(); return n; }
      function loop() {
        var total = 0;
        var read = function () { return total; };
        var fns: any[] = [];
        for (let i = 0; i < 3; i++) { fns.push(function () { (function () { total = total + i; })(); }); }
        fns.forEach(function (f: any) { f(); });
        return read() + " " + total;
      }
      console.log(declarations());
      console.log(returned());
      console.log(threeLevels());
      console.log(loop());
    `);
    expect(out.trim().split(/\r?\n/)).toEqual(["set", "set", "2", "3 3"]);
  });
});
