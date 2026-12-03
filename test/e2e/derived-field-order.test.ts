import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("fields of a derived class", () => {
  it("are initialised after super(), overriding the parent's", async () => {
    const out = await compileAndRun(`
      abstract class Base {
        abstract readonly type: string;
        id?: string;
        seen: string;
        constructor() { this.seen = String(this.type); }
      }
      class Implicit extends Base { readonly type = "implicit"; }
      class Explicit extends Base {
        readonly type = "explicit";
        after: string;
        constructor() { super(); this.after = this.type + "!"; }
      }
      class Plain { x = "parent"; }
      class Child extends Plain { x = "child"; }
      const a = new Implicit(), b = new Explicit();
      console.log(a.type, a.seen, b.type, b.seen, b.after, new Child().x);
    `);
    expect(out.trim()).toBe("implicit undefined explicit undefined explicit! child");
  }, 120000);
});
