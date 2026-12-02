import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("exported overloaded functions", () => {
  it("exports the implementation once", async () => {
    const out = await compileAndRun(`
      export function pick(a: string): string;
      export function pick(a: number): number;
      export function pick(a: any): any { return a; }
      export default function other(a: string): string;
      export default function other(a: any): any { return a + "!"; }
      console.log(pick("x"), pick(2), other("y"));
    `);
    expect(out.trim()).toBe("x 2 y!");
  }, 120000);
});
