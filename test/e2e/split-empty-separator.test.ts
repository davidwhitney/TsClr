import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("String.prototype.split", () => {
  it("splits into characters, or not at all without a separator", async () => {
    const out = await compileAndRun(`
      console.log(JSON.stringify("a{b".split("")), JSON.stringify("".split("")));
      console.log(JSON.stringify("aundefinedb".split()), JSON.stringify("a,b".split(",")));
    `);
    expect(out.trim().split("\n")).toEqual(['["a","{","b"] []', '["aundefinedb"] ["a","b"]']);
  }, 120000);
});
