import { describe, it, expect } from "vitest";
import { compileAndRun } from "../helpers/compile-and-run";

describe("Classes", () => {
  it("basic class with constructor and method", async () => {
    const output = await compileAndRun(`
      class Greeter {
        name;
        constructor(name) {
          this.name = name;
        }
        greet() {
          return "Hello, " + this.name + "!";
        }
      }
      const g = new Greeter("World");
      console.log(g.greet());
    `);
    expect(output.trim()).toBe("Hello, World!");
  });

  it("class with property initializer", async () => {
    const output = await compileAndRun(`
      class Counter {
        count = 0;
        increment() {
          this.count = this.count + 1;
        }
        getCount() {
          return this.count;
        }
      }
      const c = new Counter();
      c.increment();
      c.increment();
      c.increment();
      console.log(c.getCount());
    `);
    expect(output.trim()).toBe("3");
  });

  it("class with static method", async () => {
    const output = await compileAndRun(`
      class MathHelper {
        static square(x) {
          return x * x;
        }
      }
      console.log(MathHelper.square(7));
    `);
    expect(output.trim()).toBe("49");
  });

  it("class inheritance with super", async () => {
    const output = await compileAndRun(`
      class Animal {
        name;
        constructor(name) {
          this.name = name;
        }
        speak() {
          return this.name + " makes a noise.";
        }
      }
      class Dog extends Animal {
        constructor(name) {
          super(name);
        }
        speak() {
          return this.name + " barks.";
        }
      }
      const d = new Dog("Rex");
      console.log(d.speak());
      console.log(d.name);
    `);
    expect(output.trim()).toBe("Rex barks.\nRex");
  });

  it("instanceof check", async () => {
    const output = await compileAndRun(`
      class Foo {}
      class Bar extends Foo {}
      const b = new Bar();
      console.log(b instanceof Bar);
      console.log(b instanceof Foo);
    `);
    expect(output.trim()).toBe("true\ntrue");
  });
});

describe("Spread arguments to constructors", () => {
  it("new and super() receive each spread element", async () => {
    const output = await compileAndRun(`
      class Point {
        constructor(a, b, c) { this.text = a + "," + b + "," + c; }
      }
      class Child extends Point {
        constructor(values) { super(...values); }
      }
      class Mixed extends Point {
        constructor(values) { super("x", ...values); }
      }
      class Failure extends Error {
        constructor(values) { super(...values); }
      }
      const values = [1, 2, 3];
      console.log(new Point(...values).text);
      console.log(new Point(0, ...[1, 2]).text);
      console.log(new Child(values).text);
      console.log(new Mixed([1, 2]).text);
      console.log(new Failure(["boom"]).message);
    `);
    expect(output.trim().split("\n")).toEqual(["1,2,3", "0,1,2", "1,2,3", "x,1,2", "boom"]);
  });
});
