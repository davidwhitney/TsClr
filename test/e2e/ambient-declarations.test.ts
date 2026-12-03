import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("ambient declarations", () => {
  it("produce no code", async () => {
    const out = await compileAndRun(`
      declare global {
        const Deno: { version: string } | undefined;
      }
      export declare namespace Block {
        interface Text { text: string }
        export { Text as Plain };
      }
      declare const injected: number;
      export declare class Elsewhere { m(): void; }
      declare module "somewhere" {
        export const x: number;
      }
      console.log(typeof Deno, "ok");
    `);
    expect(out.trim()).toBe("undefined ok");
  }, 120000);
});
