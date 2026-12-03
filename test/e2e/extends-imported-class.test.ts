import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("extending an imported class", () => {
  it("runs the parent constructor and inherits its members", async () => {
    const out = await compileAndRun(`
      import { Animal } from "./animal";
      class Dog extends Animal {
        tricks: number;
        constructor(name: string) { super(name); this.tricks = 2; }
        speak() { return super.speak() + " woof"; }
      }
      class Puppy extends Animal {}
      const d = new Dog("Rex");
      console.log(d.speak(), d.tricks, d.legs, d instanceof Dog, d instanceof Animal);
      console.log(new Puppy("Bo").speak());
    `, "main.ts", {
      "animal.ts": `
        export class Animal {
          name: string;
          legs: number;
          constructor(name: string) { this.name = name; this.legs = 4; }
          speak() { return this.name + " says"; }
        }
      `,
    });
    expect(out.trim().split("\n")).toEqual(["Rex says woof 2 4 true true", "Bo says"]);
  }, 120000);

  it("also works for a built-in that is not a module variable", async () => {
    const out = await compileAndRun(`
      class Events extends EventTarget { label = "events"; }
      class Failure extends Error {}
      console.log(new Events().label, new Events() instanceof EventTarget, new Failure("no").message);
    `);
    expect(out.trim()).toBe("events true no");
  }, 120000);
});
