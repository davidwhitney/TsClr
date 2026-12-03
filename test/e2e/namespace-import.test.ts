import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("import * as ns from a module of the same assembly", () => {
  it("gives an object holding the exports", async () => {
    const out = await compileAndRun(`
      import * as math from "./math";
      console.log(math.add(1, 2), math.PI, new math.Box(4).v, Object.keys(math).sort().join());
    `, "main.ts", {
      "math.ts": `
        export const PI = 3;
        export function add(a: number, b: number) { return a + b; }
        export class Box { v: number; constructor(v: number) { this.v = v; } }
      `,
    });
    expect(out.trim()).toBe("3 3 4 Box,PI,add");
  }, 120000);
});
