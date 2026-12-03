/**
 * Class-as-function emission handler.
 * Extracted from function-writer.ts — pure mechanical refactoring.
 */

import type { IRClassDecl } from "../ir/nodes";
import { DYNAMIC } from "../ir/nodes";
import { escapeILString, sanitizeName } from "./il-writer";
import { JSV, JSOBJ, JSRT, FUNC3, CLOSURE_ENV } from "./constants";
import { EmitState, expectedArgumentCount } from "./emit-state";
import { findCapturedVars } from "./closure-analysis";
import { rewriteSuperCalls, rewriteSuperPropertyAccess, bodyHasSuperInArrows } from "./super-rewriter";

function isSuperCallStatement(stmt: any): boolean {
  return stmt.kind === "ExpressionStmt" && stmt.expression.kind === "Call"
    && stmt.expression.callee.kind === "Identifier" && stmt.expression.callee.name === "super";
}

export class ClassWriter {
  constructor(private s: EmitState) {}

  emitClassAsFunction(cls: IRClassDecl): void {
    const ctorParams = cls.constructor?.params ?? [];

    const { bodyLines } = this.s.emitWithDeferredBody(() => {
      this.s.locals = new Map();
      this.s.localCount = 0;
      this.s.currentLocals = [];
      this.s.staticNumberLocals = new Set();

      const objLocal = this.s.addLocal("$obj", JSOBJ);
      this.s.prescanLocals(cls.constructor?.body ?? []);

      if (cls.superClass && cls.superClass.kind === "Identifier") {
        this.s.currentSuperClassName = cls.superClass.name;
      } else {
        this.s.currentSuperClassName = null;
      }

      this.s.emitCreateObject();

      this.s.w.emit(`dup`);
      this.s.w.emit(`ldsfld ${JSV} ${this.s.currentModuleClass}::${sanitizeName(cls.name)}`);
      this.s.w.emit(`ldstr "prototype"`);
      this.s.w.emit(`call ${JSV} ${JSV}::GetProp(${JSV}, string)`);
      this.s.emitSetPrototype();

      this.s.storeLocal("$obj");

      // Create 'this' local early — needed by arrow functions in property initializers
      this.s.addLocal("this", JSV);
      this.s.loadLocal("$obj");
      this.s.emitWrapObject();
      this.s.storeLocal("this");

      // Make the class name accessible inside the constructor (named class expression self-reference)
      this.s.addLocal(cls.name, JSV);
      this.s.w.emit(`ldsfld ${JSV} ${this.s.currentModuleClass}::${sanitizeName(cls.name)}`);
      this.s.storeLocal(cls.name);

      for (let i = 0; i < ctorParams.length; i++) {
        this.s.addLocal(ctorParams[i].name, JSV);
        this.s.emitExtractParam(i, undefined, this.s.expressions);
        this.s.storeLocal(ctorParams[i].name);
      }

      // Track whether super() has been called (for double-call guard)
      const hasSuperClass = cls.superClass && cls.superClass.kind === "Identifier";
      const needsSuperCalledCapture = hasSuperClass && cls.constructor
        && bodyHasSuperInArrows(cls.constructor.body);
      if (hasSuperClass) {
        this.s.addLocal("$superCalled", JSV);
        this.s.w.emit(`ldc.i4.0`);
        this.s.w.emit(`call ${JSV} ${JSV}::FromBool(bool)`);
        this.s.storeLocal("$superCalled");
      }

      // Check if inner closures (in constructor body OR property initializers) capture variables
      const parentCaptured = this.s.capturedVars;
      {
        this.s.capturedVars = new Map();
        if (cls.constructor) findCapturedVars(cls.constructor.body, this.s.capturedVars);
        // Property initializers with arrow functions may capture 'this' and other variables
        for (const prop of cls.properties) {
          if (prop.init) findCapturedVars([{ kind: "ExpressionStmt", expression: prop.init } as any], this.s.capturedVars);
        }
        // If arrows capture super(), also capture $superCalled for the double-call guard
        if (needsSuperCalledCapture && !this.s.capturedVars.has("$superCalled")) {
          this.s.capturedVars.set("$superCalled", this.s.capturedVars.size);
        }

        if (this.s.capturedVars.size > 0) {
          const envLocal = this.s.addLocal("$env", CLOSURE_ENV);
          this.s.w.emit(`ldc.i4 ${this.s.capturedVars.size}`);
          this.s.w.emit(`ldnull`);
          this.s.w.emit(`newobj instance void ${CLOSURE_ENV}::.ctor(int32, ${CLOSURE_ENV})`);
          this.s.storeLocal("$env");

          // Sync 'this' to env if captured by arrow functions
          if (this.s.capturedVars.has("this")) {
            this.s.syncVarToEnv("this");
          }
          // Sync constructor params to env if captured
          for (const p of ctorParams) {
            if (this.s.capturedVars.has(p.name)) {
              this.s.syncVarToEnv(p.name);
            }
          }
          // Sync $superCalled to env if captured
          if (needsSuperCalledCapture && this.s.capturedVars.has("$superCalled")) {
            this.s.syncVarToEnv("$superCalled");
          }
        }
      }

      const emitFields = () => {
        for (const prop of cls.properties) {
          this.s.loadLocal("$obj");
          this.s.emitWrapObject();
          if (prop.isComputed && prop.computedKey) {
            // Use pre-computed key stored at class definition time (module init)
            const precomputedName = (prop as any)._precomputedKeyField;
            if (precomputedName) {
              this.s.w.emit(`ldsfld ${JSV} ${this.s.currentModuleClass}::${sanitizeName(precomputedName)}`);
            } else {
              this.s.expressions.emit(prop.computedKey);
            }
          } else {
            this.s.w.emit(`ldstr "${escapeILString(prop.name)}"`);
          }
          if (prop.init) {
            this.s.expressions.emit(prop.init);
          } else {
            this.s.emitLoadUndefined();
          }
          if (prop.isComputed && prop.computedKey) {
            this.s.emitSetPropJSVAndPop();
          } else if (prop.name.startsWith("__priv_")) {
            this.s.emitSetPropNonEnum();
          } else {
            this.s.emitSetPropAndPop();
          }
        }
      };

      // In a derived class, fields are initialised when super() returns; otherwise
      // super() would overwrite them with the parent's fields of the same name
      if (!hasSuperClass || !cls.constructor) emitFields();

      if (cls.constructor) {
        // Rewrite super.method() calls in constructor body (but NOT super() constructor calls,
        // which are handled specially by the expression-writer)
        const ctorBody = cls.superClass && cls.superClass.kind === "Identifier"
          ? rewriteSuperPropertyAccess(cls.constructor.body, cls.superClass.name)
          : cls.constructor.body;
        // super() nested in another statement: initialise the fields after the body
        const superAt = ctorBody.findIndex(isSuperCallStatement);
        ctorBody.forEach((stmt, i) => {
          this.s.statements.emit(stmt);
          if (hasSuperClass && i === superAt) emitFields();
        });
        if (hasSuperClass && superAt < 0) emitFields();

        this.s.capturedVars = parentCaptured;
      }

      // Install methods on the object — collect getter/setter pairs
      const classAccessors = new Map<string, { getterLambda?: string; setterLambda?: string; isComputed?: boolean; computedKey?: any }>();
      const normalMethods: typeof cls.methods = [];

      for (const method of cls.methods) {
        if (method.name.startsWith("$getter$") || method.name.startsWith("$setter$")) {
          const isGetter = method.name.startsWith("$getter$");
          const realName = method.name.slice(8);
          if (!classAccessors.has(realName)) classAccessors.set(realName, {});

          const safeLambdaName = method.name.replace(/[^a-zA-Z0-9_]/g, '_');
          const lambdaName = `$method_${cls.name}_${safeLambdaName}_${this.s.functionCounter++}`;
          this.s.pendingFunctions.push({
            name: lambdaName,
            decl: {
              kind: "FunctionDecl", name: lambdaName,
              params: method.params,
              body: method.body,
              isArrow: false, isGenerator: false, isAsync: false,
              closureCaptures: [], strategy: DYNAMIC,
            }
          });

          const entry = classAccessors.get(realName)!;
          if (isGetter) entry.getterLambda = lambdaName;
          else entry.setterLambda = lambdaName;
          if (method.isComputed && method.computedKey) {
            entry.isComputed = true;
            entry.computedKey = method.computedKey;
          }
        } else {
          normalMethods.push(method);
        }
      }

      for (const method of normalMethods) {
        const safeName = method.name.replace(/[^a-zA-Z0-9_]/g, '_');
        const lambdaName = `$method_${cls.name}_${safeName}_${this.s.functionCounter++}`;
        // Rewrite super.method() calls to use the superclass name (a module-level static field)
        const methodBody = cls.superClass && cls.superClass.kind === "Identifier"
          ? rewriteSuperCalls(method.body, cls.superClass.name)
          : method.body;
        this.s.pendingFunctions.push({
          name: lambdaName,
          decl: {
            kind: "FunctionDecl", name: lambdaName,
            params: method.params,
            body: methodBody,
            isArrow: false, isGenerator: method.isGenerator ?? false, isAsync: method.isAsync ?? false,
            closureCaptures: [], strategy: DYNAMIC,
          }
        });

        this.s.loadLocal("$obj");
        this.s.emitWrapObject();
        if (method.isComputed && method.computedKey) {
          this.s.expressions.emit(method.computedKey);
          this.s.emitCreateJSFunction(this.s.currentModuleClass, lambdaName, method.name, expectedArgumentCount(method.params));
          this.s.emitWrapObject();
          this.s.emitSetPropNonEnumJSV();
        } else {
          this.s.w.emit(`ldstr "${escapeILString(method.name)}"`);
          this.s.emitCreateJSFunction(this.s.currentModuleClass, lambdaName, method.name, expectedArgumentCount(method.params));
          this.s.emitWrapObject();
          this.s.emitSetPropNonEnum(); // class methods are non-enumerable per ES spec
        }
      }

      // Install accessor properties
      for (const [name, acc] of classAccessors) {
        this.s.loadLocal("$obj");
        this.s.emitWrapObject();
        if (acc.isComputed && acc.computedKey) {
          this.s.expressions.emit(acc.computedKey);
        } else {
          this.s.w.emit(`ldstr "${escapeILString(name)}"`);
        }
        if (acc.getterLambda) {
          this.s.emitCreateJSFunction(this.s.currentModuleClass, acc.getterLambda, `get ${name}`, 0);
          this.s.emitWrapObject();
        } else {
          this.s.emitLoadUndefined();
        }
        if (acc.setterLambda) {
          this.s.emitCreateJSFunction(this.s.currentModuleClass, acc.setterLambda, `set ${name}`, 1);
          this.s.emitWrapObject();
        } else {
          this.s.emitLoadUndefined();
        }
        if (acc.isComputed && acc.computedKey) {
          this.s.w.emit(`call void ${JSRT}::DefineAccessorJSV(${JSV}, ${JSV}, ${JSV}, ${JSV})`);
        } else {
          this.s.w.emit(`call void ${JSRT}::DefineAccessor(${JSV}, string, ${JSV}, ${JSV})`);
        }
      }

      this.s.loadLocal("$obj");
      this.s.emitWrapObject();
      this.s.w.emit(`ret`);
    });

    // Write the method with header (deferred pattern)
    const sig = `.method public hidebysig static ${JSV}\n  ${sanitizeName("$new_" + cls.name)}(${JSV} 'thisArg', ${JSV}[] 'args') cil managed`;
    this.s.emitMethodWithBody(sig, bodyLines);

    // Also emit a JSFunction constructor wrapper
    this.s.w.emit(`.method public hidebysig static ${JSV}`);
    this.s.w.emit(`  ${sanitizeName("$ctor_" + cls.name)}(${JSV} 'thisArg', ${JSV}[] 'args') cil managed`);
    this.s.w.emit(`{`);
    this.s.w.indent();
    this.s.w.emit(`.maxstack 4`);
    this.s.w.emit(`ldarg.0`);
    this.s.w.emit(`ldarg.1`);
    this.s.w.emit(`call ${JSV} ${this.s.currentModuleClass}::${sanitizeName("$new_" + cls.name)}(${JSV}, ${JSV}[])`);
    this.s.w.emit(`ret`);
    this.s.w.dedent();
    this.s.w.emit(`}`);
    this.s.w.emitBlank();
  }
}
