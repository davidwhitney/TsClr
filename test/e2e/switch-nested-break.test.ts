import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("break nested inside a switch clause", () => {
  it("leaves the switch, not the enclosing loop", async () => {
    const out = await compileAndRun(`
      function f(x: number, stop: boolean): string {
        let r = "";
        switch (x) {
          case 1:
            if (stop) break;
            r += "one";
          case 2:
            r += "two";
            break;
          default:
            r += "other";
        }
        return r + ".";
      }
      console.log(f(1, true), f(1, false), f(2, false), f(3, false));
      let seen = "";
      for (let i = 0; i < 3; i++) {
        switch (i) {
          case 1: { seen += "b"; break; }
          default: seen += "d";
        }
        seen += i;
      }
      console.log(seen);
      let n = 0;
      outer: for (;;) {
        switch (++n) {
          case 3: break outer;
        }
      }
      console.log(n);
    `);
    expect(out.trim().split("\n")).toEqual([". onetwo. two. other.", "d0b1d2", "3"]);
  }, 120000);
});
