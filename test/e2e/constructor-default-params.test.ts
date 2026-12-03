import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("constructor parameter defaults", () => {
  it("apply when the argument is missing or undefined", async () => {
    const out = await compileAndRun(`
      class A {
        v: string; n: number;
        constructor(v: string = "dflt", n = v.length) { this.v = v; this.n = n; }
      }
      const a = new A(), b = new A("x"), c = new A(undefined, 9);
      console.log(a.v, a.n, b.v, b.n, c.v, c.n);
    `);
    expect(out.trim()).toBe("dflt 4 x 1 dflt 9");
  }, 120000);
});
