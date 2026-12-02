import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("apply with array-like argument lists", () => {
  it("passes arguments objects and array-likes through", async () => {
    const out = await compileAndRun(`
      function join(a: any, b: any): string { return String(a) + "," + String(b); }
      function forward(_a: any, _b: any): any { return join.apply(null, arguments as any); }
      function reflect(_a: any, _b: any): any { return Reflect.apply(join, null, arguments as any); }
      console.log(forward(1, 2));
      console.log(reflect(3, 4));
      console.log((join as any).apply(null, { length: 2, 0: "x", 1: "y" }));
      console.log((join as any).apply(null, [5, 6]));
      console.log((join as any).apply(null));
    `);
    expect(out.trim().split(/\r?\n/)).toEqual(["1,2", "3,4", "x,y", "5,6", "undefined,undefined"]);
  });
});
