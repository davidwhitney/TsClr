import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("export default <expression>", () => {
  it("exports the value of the expression", async () => {
    const out = await compileAndRun(`
      import text from "./text";
      import obj from "./obj";
      import fn from "./fn";
      console.log(text, obj.a, obj.twice(4), fn(2));
    `, "main.ts", {
      "text.ts": `export default "plain";`,
      "obj.ts": `
        const a = 1;
        export default { a, twice: (n: number) => n * 2 };
      `,
      "fn.ts": `
        function add(n: number) { return n + 1; }
        export default add;
      `,
    });
    expect(out.trim()).toBe("plain 1 8 3");
  }, 120000);
});
