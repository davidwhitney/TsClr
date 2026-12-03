/**
 * Expression emission handler.
 * Extracted from emitter.ts — pure mechanical refactoring.
 */

import type { IRExpression, IRParam, IRFunctionDecl, IRStatement } from "../ir/nodes";
import { DYNAMIC } from "../ir/nodes";
import { ILWriter, escapeILString, sanitizeName } from "./il-writer";
import { JSV, JSOBJ, JSARR, JSSTR, JSRT, REALM, FUNC3, CLOSURE_ENV, INLINE_CACHE, SYS_MATH, SYS_STRING, JSBIGINT, JSFN, ASYNC_HELPERS, GENERATOR_HELPERS, MODULE_RESOLVER } from "./constants";
import { EmitState, type ExpressionHandler, expectedArgumentCount } from "./emit-state";
import type { ExpressionEmitContext } from "./expression-emit-context";
import { OperatorEmitter } from "./expressions/operator-emitter";

/**
 * Format a JS number for CIL `ldc.r8`. ilasm can struggle with very large
 * integer literals (>15 significant digits) because it parses them as
 * decimal and loses precision. For safety, emit such values in scientific
 * notation which ilasm handles correctly.
 */
function formatDoubleForIL(value: number): string {
  if (Object.is(value, -0)) return "-0.0";
  if (!Number.isFinite(value)) {
    // NaN / Infinity / -Infinity are handled elsewhere, but just in case:
    if (Number.isNaN(value)) return "(00 00 00 00 00 00 F8 7F)";
    return value > 0 ? "(00 00 00 00 00 00 F0 7F)" : "(00 00 00 00 00 00 F0 FF)";
  }
  const s = String(value);
  // If JavaScript already uses exponential notation (e.g. "1e+20"), ilasm
  // doesn't understand the '+' sign in the exponent — rewrite as e.g. "1e20".
  // Also handle negative exponents which ilasm does understand.
  if (/[eE]/.test(s)) {
    // Rewrite to a form ilasm accepts: strip '+' from positive exponent
    return s.replace(/[eE]\+?/, 'e');
  }
  // If the decimal string is too long (>15 digits), precision may be lost
  // by ilasm. Use toPrecision to get a scientific notation form.
  const digits = s.replace(/[-.]/, '');
  if (digits.length > 15) {
    // Use exponential form
    return value.toExponential().replace(/[eE]\+?/, 'e');
  }
  return s;
}

// Names that are always resolved from the global object (not module fields)
const GLOBAL_NAMES = new Set([
  "console", "Math", "globalThis", "undefined", "NaN", "Infinity",
  "isNaN", "isFinite", "parseInt", "parseFloat",
  "Object", "Array", "Function", "String", "Number", "Boolean",
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError",
  "JSON", "Date", "RegExp", "Map", "Set", "WeakMap", "WeakSet",
  "Promise", "Symbol", "Proxy", "Reflect", "WeakRef",
]);

export class ExpressionWriter implements ExpressionHandler, ExpressionEmitContext {
  private operators: OperatorEmitter;
  private _skipStrictUndeclaredCheck = false;

  constructor(public s: EmitState) {
    this.operators = new OperatorEmitter(this);
  }

  /** Get or create a module-level static string field for a property name constant */
  emitPropertyNameLoad(name: string): void {
    if (!this.s.propertyNameConstants.has(name)) {
      const sanitized = name.replace(/[^a-zA-Z0-9_]/g, '_');
      const field = `'$pn_${sanitized}_${this.s.propertyNameConstants.size}'`;
      this.s.propertyNameConstants.set(name, field);
    }
    const field = this.s.propertyNameConstants.get(name)!;
    this.s.w.emit(`ldsfld string ${this.s.currentModuleClass}::${field}`);
  }

  /**
   * Emit an expression. ALWAYS produces a JSValue on the stack.
   * Static-typed expressions are auto-boxed at the end.
   * This is the safe method to call from statement/call/assignment emitters.
   */
  emit(expr: IRExpression): void {
    this.emitRaw(expr);

    // Auto-box: convert native types to JSValue when needed.
    const producesFloat64 =
      (expr.kind === "Literal" && expr.strategy?.clrType === "float64" && expr.strategy?.mode === "static") ||
      (expr.kind === "BinaryOp" && expr.strategy?.clrType === "float64" && expr.strategy?.mode === "static") ||
      (expr.kind === "BinaryOp" && this.s.isEffectivelyFloat64((expr as any).left) && this.s.isEffectivelyFloat64((expr as any).right)
        && ["+", "-", "*", "/", "%", "**"].includes((expr as any).op)) ||
      (expr.kind === "Identifier" && this.s.staticNumberLocals.has((expr as any).name)) ||
      (expr.kind === "UpdateOp" && (expr as any).operand?.kind === "Identifier" && this.s.staticNumberLocals.has((expr as any).operand.name));

    const producesBool =
      (expr.kind === "BinaryOp" && expr.strategy?.clrType === "bool" && expr.strategy?.mode === "static")
      || (expr.kind === "BinaryOp"
        && ["<", ">", "<=", ">=", "===", "!==", "==", "!="].includes((expr as any).op)
        && this.s.isEffectivelyFloat64((expr as any).left)
        && this.s.isEffectivelyFloat64((expr as any).right));

    if (producesFloat64) {
      this.s.emitBoxDouble();
    } else if (producesBool) {
      this.s.emitBoxBool();
    }
  }

  /**
   * Emit an expression in its native type (float64/string/bool for static, JSValue for dynamic).
   * Used internally by the static path in emitBinaryOp and emitAs* helpers.
   */
  emitRaw(expr: IRExpression): void {
    switch (expr.kind) {
      case "Literal":
        this.emitLiteral(expr);
        break;
      case "Identifier":
        this.emitIdentifier(expr);
        break;
      case "BinaryOp":
        this.operators.emitBinaryOp(expr);
        break;
      case "UnaryOp":
        this.operators.emitUnaryOp(expr);
        break;
      case "UpdateOp":
        this.operators.emitUpdateOp(expr);
        break;
      case "Call":
        this.emitCall(expr);
        break;
      case "New":
        this.emitNew(expr);
        break;
      case "PropertyAccess":
        this.emitPropertyAccess(expr);
        break;
      case "ElementAccess":
        this.emit(expr.object);
        this.emit(expr.index);
        this.s.w.emit(`call ${JSV} ${JSV}::GetPropJSV(${JSV}, ${JSV})`);
        break;
      case "Assignment":
        this.emitAssignment(expr);
        break;
      case "Conditional":
        this.emitConditional(expr);
        break;
      case "Logical":
        this.emitLogical(expr);
        break;
      case "ObjectLiteral":
        this.emitObjectLiteral(expr);
        break;
      case "ArrayLiteral":
        this.emitArrayLiteral(expr);
        break;
      case "Function":
        this.emitFunctionExpression(expr);
        break;
      case "TemplateLiteral":
        this.emitTemplateLiteral(expr);
        break;
      case "TypeOf":
        // typeof undeclaredVar should return "undefined", not throw ReferenceError
        this._skipStrictUndeclaredCheck = true;
        this.emit(expr.operand);
        this._skipStrictUndeclaredCheck = false;
        this.s.w.emit(`call ${JSV} ${JSRT}::TypeOf(${JSV})`);
        break;
      case "InstanceOf":
        this.emit(expr.left);
        this.emit(expr.right);
        this.s.w.emit(`call bool ${JSRT}::InstanceOf(${JSV}, ${JSV})`);
        this.s.emitBoxBool();
        break;
      default:
        this.s.w.emit(`// TODO expression: ${(expr as any).kind}`);
        this.s.emitLoadUndefined();
    }
  }

  private emitLiteral(lit: { value: string | number | boolean | null | undefined; strategy?: any; __bigint?: boolean }): void {
    // BigInt literal
    if ((lit as any).__bigint && typeof lit.value === "string") {
      this.s.w.emit(`ldstr "${escapeILString(lit.value)}"`);
      this.s.w.emit(`call ${JSBIGINT} ${JSBIGINT}::From(string)`);
      this.s.w.emit(`call ${JSV} ${JSV}::FromBigInt(${JSBIGINT})`);
      return;
    }

    if (lit.value === undefined) {
      this.s.emitLoadUndefined();
    } else if (lit.value === null) {
      this.s.emitLoadNull();
    } else if (typeof lit.value === "boolean") {
      if (lit.strategy?.mode === "static") {
        this.s.w.emit(lit.value ? `ldc.i4.1` : `ldc.i4.0`);
      } else {
        if (lit.value) { this.s.emitLoadTrue(); } else { this.s.emitLoadFalse(); }
      }
    } else if (typeof lit.value === "number") {
      this.s.w.emit(`ldc.r8 ${formatDoubleForIL(lit.value)}`);
      // Only box if dynamic path
      if (lit.strategy?.mode !== "static") {
        this.s.emitBoxDouble();
      }
    } else if (typeof lit.value === "string") {
      this.s.w.emit(`ldstr "${escapeILString(lit.value)}"`);
      // Only box if dynamic path
      if (lit.strategy?.mode !== "static") {
        this.s.emitBoxString();
      }
    }
  }

  private emitIdentifier(id: { name: string; binding: string; strategy?: any }): void {
    if (id.name === "this") {
      // Check if 'this' is captured from an outer scope (arrow functions)
      if (this.s.readsClosure.includes("this")) {
        this.emitClosureRead("this");
      } else if (this.s.locals.has("this")) {
        this.s.loadLocal("this");
      } else if (this.s.isInModuleInit) {
        // In module-level code, 'this' is globalThis (or undefined in strict mode)
        this.s.emitRealmCurrent();
        this.s.w.emit(`callvirt instance ${JSOBJ} ${REALM}::get_GlobalObject()`);
        this.s.emitWrapObject();
      } else {
        this.s.w.emit(`ldarg.0`); // thisArg
      }
      return;
    }

    // Check if this variable is captured from an outer scope (read from ClosureEnv.Current)
    if (this.s.readsClosure.includes(id.name)) {
      this.emitClosureRead(id.name);
      return;
    }

    // If this variable is shared with inner closures (capturedVars) AND is a local,
    // read from ClosureEnv to see mutations made by callbacks.
    // Only apply for function-scoped vars (not module vars, not import bindings,
    // and not function params — params are synced to env at start so local is fine for reads).
    if (this.s.capturedVars.has(id.name) && this.s.locals.has("$env")
        && this.s.locals.has(id.name) && !this.s.moduleVarNames.has(id.name)
        && !this.s.importBindings.has(id.name)
        && !this.s.functionDeclNames.has(id.name)
        && id.name !== "this" && id.name !== "arguments") {
      const slot = this.s.capturedVars.get(id.name)!;
      this.s.loadLocal("$env");
      this.s.w.emit(`ldc.i4 ${slot}`);
      this.s.w.emit(`callvirt instance ${JSV} ${CLOSURE_ENV}::Get(int32)`);
      return;
    }

    // Mapped arguments: read parameter from $paramStore to reflect arguments[i] writes
    if (this.s.usesMappedArguments && this.s.parameterIndices.has(id.name) && this.s.locals.has("$paramStore")) {
      this.s.loadLocal("$paramStore");
      this.s.w.emit(`ldc.i4 ${this.s.parameterIndices.get(id.name)}`);
      this.s.w.emit(`ldelem ${JSV}`);
      return;
    }

    // Check for local variable
    if (this.s.locals.has(id.name)) {
      this.s.loadLocal(id.name);
      // TDZ check for parameters during default value evaluation
      if (this.s.paramTDZVars.has(id.name)) {
        this.s.w.emit(`ldstr "${escapeILString(id.name)}"`);
        this.s.w.emit(`call ${JSV} ${JSV}::CheckTDZ(${JSV}, string)`);
      }
      return;
    }

    // Check for imported binding (cross-module)
    if (this.s.importBindings.has(id.name)) {
      const binding = this.s.importBindings.get(id.name)!;
      if (binding.isNative) {
        // Native module — resolve at runtime via ModuleResolver
        if (binding.exportName === "*") {
          // import * as fs from 'fs' — resolve entire module namespace
          this.s.w.emit(`call class ${MODULE_RESOLVER} ${MODULE_RESOLVER}::get_Current()`);
          this.s.w.emit(`ldstr "${escapeILString(binding.source ?? id.name)}"`);
          this.s.w.emit(`ldstr ""`);
          this.s.w.emit(`callvirt instance ${JSV} ${MODULE_RESOLVER}::Resolve(string, string)`);
        } else {
          // import { readFileSync } from 'fs' — resolve specific export
          this.s.w.emit(`call class ${MODULE_RESOLVER} ${MODULE_RESOLVER}::get_Current()`);
          this.s.w.emit(`ldstr "${escapeILString(binding.source ?? id.name)}"`);
          this.s.w.emit(`ldstr "${escapeILString(binding.exportName)}"`);
          this.s.w.emit(`ldstr ""`);
          this.s.w.emit(`callvirt instance ${JSV} ${MODULE_RESOLVER}::ResolveExport(string, string, string)`);
        }
        return;
      }
      this.s.w.emit(`call ${JSV} ${binding.moduleClass}::${sanitizeName("$GetExport$" + binding.exportName)}()`);
      return;
    }

    // Check for module-level variable (static field)
    if (this.s.moduleVarNames.has(id.name)) {
      this.s.w.emit(`ldsfld ${JSV} ${this.s.currentModuleClass}::${sanitizeName(id.name)}`);
      // TDZ check for let/const module vars
      if (this.s.moduleTDZVars.has(id.name)) {
        this.s.w.emit(`ldstr "${escapeILString(id.name)}"`);
        this.s.w.emit(`call ${JSV} ${JSV}::CheckTDZ(${JSV}, string)`);
      }
      return;
    }

    // Resolve from global object
    this.s.emitRealmCurrent();
    this.s.w.emit(`callvirt instance ${JSOBJ} ${REALM}::get_GlobalObject()`);
    this.s.emitWrapObject();

    // Throw ReferenceError for unresolvable references (ES §6.2.4.5 GetValue step 3)
    // typeof operands bypass this check — typeof undeclaredVar returns "undefined"
    if (!this._skipStrictUndeclaredCheck) {
      this.s.w.emit(`dup`);
      this.emitPropertyNameLoad(id.name);
      this.s.w.emit(`call bool ${JSV}::HasPropStr(${JSV}, string)`);
      const hasGlobal = this.s.w.newLabel("HAS_GLOBAL");
      this.s.w.emit(`brtrue ${hasGlobal}`);
      this.s.w.emit(`pop`); // pop the global object
      this.s.w.emit(`ldstr "${escapeILString(id.name)} is not defined"`);
      this.s.w.emit(`newobj instance void [TsClr.Runtime]TsClr.Runtime.CilBinding.JSReferenceError::.ctor(string)`);
      this.s.w.emit(`throw`);
      this.s.w.emit(`${hasGlobal}:`);
    }

    this.emitPropertyNameLoad(id.name);
    this.s.w.emit(`call ${JSV} ${JSV}::GetProp(${JSV}, string)`);
  }

  /** Read a captured variable from ClosureEnv.Current */
  emitClosureRead(name: string): void {
    if (this.s.locals.has("$env_cache")) {
      this.s.loadLocal("$env_cache");
    } else {
      this.s.w.emit(`call ${CLOSURE_ENV} ${CLOSURE_ENV}::get_Current()`);
    }
    const slot = this.s.closureSlotMap.get(name);
    if (slot !== undefined) {
      this.s.w.emit(`ldc.i4 ${slot}`);
      this.s.w.emit(`callvirt instance ${JSV} ${CLOSURE_ENV}::Get(int32)`);
    } else {
      this.s.w.emit(`pop`);
      this.s.emitLoadUndefined();
    }
  }

  /** Write to a captured variable in ClosureEnv.Current */
  emitClosureWrite(name: string): void {
    const slot = this.s.closureSlotMap.get(name);
    if (slot !== undefined) {
      const tmp = "$cw_tmp_" + this.s.w.newLabel("");
      if (!this.s.locals.has(tmp)) this.s.addLocal(tmp, JSV);
      this.s.storeLocal(tmp);
      if (this.s.locals.has("$env_cache")) {
        this.s.loadLocal("$env_cache");
      } else {
        this.s.w.emit(`call ${CLOSURE_ENV} ${CLOSURE_ENV}::get_Current()`);
      }
      this.s.w.emit(`ldc.i4 ${slot}`);
      this.s.loadLocal(tmp);
      this.s.w.emit(`callvirt instance void ${CLOSURE_ENV}::Set(int32, ${JSV})`);
    }
  }


  private emitCall(call: { callee: IRExpression; thisArg: IRExpression | null; args: IRExpression[] }): void {
    // Runtime helper dispatch — map of $runtime_xxx names to emitters
    const runtimeHelpers: Record<string, () => void> = {
      "$runtime_keys": () => {
        this.emit(call.args[0]);
        this.s.w.emit(`call ${JSV} ${JSRT}::GetOwnKeys(${JSV})`);
      },
      "$runtime_getIterator": () => {
        this.emit(call.args[0]);
        this.s.w.emit(`call ${JSV} ${JSRT}::GetIterator(${JSV})`);
      },
      "$runtime_iteratorRest": () => {
        this.emit(call.args[0]);
        this.s.w.emit(`call ${JSV} ${JSRT}::IteratorRest(${JSV})`);
      },
      "$runtime_iteratorClose": () => {
        this.emit(call.args[0]);
        this.s.w.emit(`call ${JSV} ${JSRT}::IteratorClose(${JSV})`);
      },
      "$runtime_iteratorCloseSafe": () => {
        this.emit(call.args[0]);
        this.s.w.emit(`call ${JSV} ${JSRT}::IteratorCloseSafe(${JSV})`);
      },
      "$runtime_requireObjectCoercible": () => {
        this.emit(call.args[0]);
        this.s.w.emit(`call ${JSV} ${JSRT}::RequireObjectCoercible(${JSV})`);
      },
      "$runtime_toPropertyKey": () => {
        // ToPropertyKey: if symbol, keep as-is; otherwise ToString
        this.emit(call.args[0]);
        this.s.w.emit(`call string ${JSV}::ToStr(${JSV})`);
        this.s.w.emit(`call ${JSV} ${JSV}::FromString(string)`);
      },
      "$runtime_throwTypeError": () => {
        this.emit(call.args[0]);
        this.s.w.emit(`call string ${JSV}::ToStr(${JSV})`);
        this.s.w.emit(`newobj instance void [TsClr.Runtime]TsClr.Runtime.CilBinding.JSTypeError::.ctor(string)`);
        this.s.w.emit(`throw`);
      },
      "$runtime_throwReferenceError": () => {
        this.emit(call.args[0]);
        this.s.w.emit(`call string ${JSV}::ToStr(${JSV})`);
        this.s.w.emit(`newobj instance void [TsClr.Runtime]TsClr.Runtime.CilBinding.JSReferenceError::.ctor(string)`);
        this.s.w.emit(`throw`);
      },
      "$runtime_awaitSync": () => {
        this.emit(call.args[0]);
        this.s.w.emit(`call ${JSV} ${ASYNC_HELPERS}::AwaitSync(${JSV})`);
      },
      "$runtime_createIterator": () => {
        this.emit(call.args[0]);
        this.s.w.emit(`call ${JSV} ${GENERATOR_HELPERS}::CreateIterator(${JSV})`);
      },
      "$runtime_createLazyIterator": () => {
        this.emit(call.args[0]); // body function
        this.emit(call.args[1]); // thisArg
        this.emit(call.args[2]); // arguments
        this.s.w.emit(`call ${JSV} ${GENERATOR_HELPERS}::CreateLazyIterator(${JSV}, ${JSV}, ${JSV})`);
      },
      "$runtime_createYieldCollector": () => {
        this.s.emitCreateArray();
        this.s.emitWrapObject();
      },
      "$runtime_getYieldFn": () => {
        this.emit(call.args[0]);
        this.s.w.emit(`call ${JSV} ${GENERATOR_HELPERS}::CreateYieldFunction(${JSV})`);
      },
      "$runtime_yieldDelegate": () => {
        this.emit(call.args[0]); // $yield function
        this.emit(call.args[1]); // iterable
        this.s.w.emit(`call ${JSV} ${GENERATOR_HELPERS}::YieldDelegate(${JSV}, ${JSV})`);
      },
      "$runtime_objectRest": () => {
        this.emit(call.args[0]);
        this.emit(call.args[1]);
        this.s.w.emit(`call ${JSV} ${JSRT}::ObjectRest(${JSV}, ${JSV})`);
      },
      "$runtime_copyProperties": () => {
        // CopyProperties(target, source) — copies parent fields to child object
        // target is "this" (a JSValue), source is the super call result (a JSValue)
        this.emit(call.args[0]); // this (JSValue)
        this.emit(call.args[1]); // superResult (JSValue)
        this.s.w.emit(`call void ${JSRT}::CopyPropertiesFromJSValue(${JSV}, ${JSV})`);
        this.s.emitLoadUndefined(); // runtime helpers must push a value
      },
    };

    if (call.callee.kind === "Identifier" && runtimeHelpers[call.callee.name]) {
      runtimeHelpers[call.callee.name]();
      return;
    }

    // Special: super(args) in a class constructor
    if (call.callee.kind === "Identifier" && call.callee.name === "super" && this.s.currentSuperClassName) {
      // Call the super constructor first (parent constructor side effects must run)
      // Store result to temp for guard check before binding to this.
      if (!this.s.locals.has("$superResult_tmp")) this.s.addLocal("$superResult_tmp", JSV);
      const superName = this.s.currentSuperClassName;
      // Only a class of this module has a $new_ method. For an imported or global
      // parent, load the constructor as a value and call ConstructFunc
      if (this.s.importBindings.has(superName) || !this.s.moduleVarNames.has(superName)) {
        this.s.loadLocal("$obj");
        this.emit({ ...call.callee, name: superName } as IRExpression);
        if (call.args.length === 1 && call.args[0].kind === "Spread"
            && call.args[0].argument.kind === "Identifier" && call.args[0].argument.name === "$passthrough_args") {
          this.s.w.emit(`ldarg.1`); // forward the constructor's own arguments
        } else {
          this.emitJSValueArray(call.args);
        }
        this.s.emitLoadUndefined();
        this.s.w.emit(`call ${JSV} ${JSV}::ConstructFunc(${JSV}, ${JSV}[], ${JSV})`);
        // Stack: [$obj, superResult]
        this.s.storeLocal("$superResult_tmp");
        this.s.w.emit(`pop`); // pop $obj — will re-push after guard
      } else {
        this.s.emitLoadUndefined();
        // Handle super(...args) — if single spread arg of the raw args param, forward directly
        if (call.args.length === 1 && call.args[0].kind === "Spread"
            && call.args[0].argument.kind === "Identifier" && call.args[0].argument.name === "$passthrough_args") {
          // Forward raw args array from the constructor
          this.s.w.emit(`ldarg.1`); // args parameter
        } else {
          this.emitJSValueArray(call.args);
        }
        this.s.w.emit(`call ${JSV} ${this.s.currentModuleClass}::${sanitizeName("$new_" + this.s.currentSuperClassName)}(${JSV}, ${JSV}[])`);
        // Stack: [superResult]
        this.s.storeLocal("$superResult_tmp");
      }

      // Guard: throw ReferenceError if super() already called (ES §12.3.7.1)
      // The parent constructor has already run (side effects like count++ happen),
      // but binding the result to 'this' fails if already bound.
      if (this.s.locals.has("$superCalled")) {
        this.s.loadLocal("$superCalled");
        this.s.w.emit(`call bool ${JSV}::ToBool(${JSV})`);
        const superOk = this.s.w.newLabel("SUPER_OK");
        this.s.w.emit(`brfalse ${superOk}`);
        this.s.w.emit(`ldstr "super() is already called"`);
        this.s.w.emit(`newobj instance void [TsClr.Runtime]TsClr.Runtime.CilBinding.JSReferenceError::.ctor(string)`);
        this.s.w.emit(`throw`);
        this.s.w.emit(`${superOk}:`);
      }

      // Now bind the result to this (CopyAllProperties)
      this.s.loadLocal("$obj");
      this.s.loadLocal("$superResult_tmp");
      this.s.w.emit(`call void ${JSRT}::CopyAllProperties(${JSOBJ}, ${JSV})`);

      // Set $superCalled = true after successful super() call
      if (this.s.locals.has("$superCalled")) {
        this.s.w.emit(`ldc.i4.1`);
        this.s.w.emit(`call ${JSV} ${JSV}::FromBool(bool)`);
        this.s.storeLocal("$superCalled");
        // Sync to closure env if captured
        if (this.s.capturedVars.has("$superCalled") && this.s.locals.has("$env")) {
          this.s.syncVarToEnv("$superCalled");
        }
      }

      this.s.loadLocal("$obj");
      this.s.emitWrapObject();
      return;
    }

    // === Fast-path recursive call optimization ===
    if (call.callee.kind === "Identifier" && !call.thisArg
        && this.s.currentFunctionName === call.callee.name
        && this.s.currentFastVariant
        && !call.args.some(a => a.kind === "Spread")) {
      for (const arg of call.args) {
        this.emitAsFloat64(arg);
      }
      const paramTypes = call.args.map(() => "float64").join(", ");
      this.s.w.emit(`call float64 ${this.s.currentModuleClass}::${sanitizeName(call.callee.name + "$fast")}(${paramTypes})`);
      return;
    }

    // === Devirtualized direct call for known module-level function declarations ===
    if (call.callee.kind === "Identifier" && !call.thisArg
        && this.s.functionDeclNames.has(call.callee.name)
        && this.s.moduleVarNames.has(call.callee.name)
        && !GLOBAL_NAMES.has(call.callee.name)
        && !this.s.importBindings.has(call.callee.name)
        && !call.args.some(a => a.kind === "Spread")) {
      if (call.args.length <= 6) {
        // Buffered arg path — avoid JSValue[] allocation
        this.s.w.emit(`ldsfld ${JSV} ${this.s.currentModuleClass}::${sanitizeName(call.callee.name)}`);
        this.s.emitLoadUndefined();
        for (const arg of call.args) {
          this.emit(arg);
        }
        this.emitCallFuncN(call.args.length);
      } else {
        // Direct static call with array for 7+ args
        this.s.emitLoadUndefined();
        this.emitJSValueArray(call.args);
        this.s.w.emit(`call ${JSV} ${this.s.currentModuleClass}::${sanitizeName(call.callee.name)}(${JSV}, ${JSV}[])`);
      }
      return;
    }

    // Push thisArg and callee
    if (call.callee.kind === "PropertyAccess") {
      // Method call: obj.method(args) — obj is the thisArg
      // Stack result: [thisArg, func] (swapped later by the fast-path caller)
      // When thisArg === callee.object (same IR node), emit once into temp to avoid double evaluation
      if (call.thisArg && call.thisArg !== call.callee.object) {
        this.emit(call.thisArg);
        this.emit(call.callee.object);
        this.emitPropertyNameLoad(call.callee.property);
        this.s.w.emit(`call ${JSV} ${JSV}::GetProp(${JSV}, string)`);
      } else {
        // Emit object ONCE into temp, use for both thisArg and method lookup
        const tmpObj = "$mobj_" + this.s.w.newLabel("");
        if (!this.s.locals.has(tmpObj)) this.s.addLocal(tmpObj, JSV);
        this.emit(call.callee.object);
        this.s.storeLocal(tmpObj);
        this.s.loadLocal(tmpObj); // push as thisArg
        this.s.loadLocal(tmpObj); // push to get method from
        this.emitPropertyNameLoad(call.callee.property);
        this.s.w.emit(`call ${JSV} ${JSV}::GetProp(${JSV}, string)`);
      }
    } else {
      // Regular call: func(args) — no receiver
      if (call.thisArg) {
        this.emit(call.thisArg);
      } else {
        this.s.emitLoadUndefined();
      }
      this.emit(call.callee);
    }

    // Build args and invoke
    const hasSpread = call.args.some(a => a.kind === "Spread");

    // Arity-specific fast path: 0-6 args without spread
    if (!hasSpread && call.args.length <= 6) {
      // Stack currently: [thisArg, func]
      // We need: [func, thisArg, arg0, arg1, ...] for static call
      const tmpFunc = "$call_func_" + this.s.w.newLabel("");
      const tmpThis = "$call_this_" + this.s.w.newLabel("");
      if (!this.s.locals.has(tmpFunc)) this.s.addLocal(tmpFunc, JSV);
      if (!this.s.locals.has(tmpThis)) this.s.addLocal(tmpThis, JSV);

      this.s.storeLocal(tmpFunc);
      this.s.storeLocal(tmpThis);

      this.s.loadLocal(tmpFunc);
      this.s.loadLocal(tmpThis);
      for (const arg of call.args) {
        this.emit(arg);
      }

      this.emitCallFuncN(call.args.length);
      return;
    }

    if (hasSpread) {
      this.s.emitCreateArray();
      for (const arg of call.args) {
        this.s.w.emit(`dup`);
        if (arg.kind === "Spread") {
          this.emit(arg.argument);
          this.s.w.emit(`call void ${JSRT}::SpreadIntoArray(${JSARR}, ${JSV})`);
        } else {
          this.emit(arg);
          this.s.emitArrayPush();
        }
      }
      this.s.w.emit(`call ${JSV}[] ${JSRT}::ArrayToArgs(${JSARR})`);
    } else {
      this.emitJSValueArray(call.args);
    }

    // Stack: [thisArg, func, argsArray]
    const tmpArgs = "$call_args_" + this.s.w.newLabel("");
    const tmpFunc = "$call_func_" + this.s.w.newLabel("");
    const tmpThis = "$call_this_" + this.s.w.newLabel("");

    if (!this.s.locals.has(tmpArgs)) this.s.addLocal(tmpArgs, `${JSV}[]`);
    if (!this.s.locals.has(tmpFunc)) this.s.addLocal(tmpFunc, JSV);
    if (!this.s.locals.has(tmpThis)) this.s.addLocal(tmpThis, JSV);

    this.s.storeLocal(tmpArgs);
    this.s.storeLocal(tmpFunc);
    this.s.storeLocal(tmpThis);

    this.s.loadLocal(tmpFunc);
    this.s.loadLocal(tmpThis);
    this.s.loadLocal(tmpArgs);
    this.s.w.emit(`call ${JSV} ${JSV}::CallFunc(${JSV}, ${JSV}, ${JSV}[])`);
  }

  private emitNew(expr: { callee: IRExpression; args: IRExpression[] }): void {
    // Special: $runtime_regex
    if (expr.callee.kind === "Identifier" && expr.callee.name === "$runtime_regex") {
      this.emit(expr.args[0]);
      this.s.w.emit(`call string ${JSV}::ToStr(${JSV})`);
      if (expr.args.length > 1) {
        this.emit(expr.args[1]);
        this.s.w.emit(`call string ${JSV}::ToStr(${JSV})`);
      } else {
        this.s.w.emit(`ldstr ""`);
      }
      this.s.w.emit(`newobj instance void [TsClr.Runtime]TsClr.Runtime.CilBinding.JSRegExp::.ctor(string, string)`);
      this.s.emitWrapObject();
      return;
    }

    this.emit(expr.callee);

    this.emitJSValueArray(expr.args);

    this.s.emitLoadUndefined();
    this.s.w.emit(`call ${JSV} ${JSV}::ConstructFunc(${JSV}, ${JSV}[], ${JSV})`);
  }

  private emitPropertyAccess(expr: { object: IRExpression; property: string }): void {
    this.emit(expr.object);
    this.emitPropertyNameLoad(expr.property);

    // Use inline-cached property access for hot paths
    const cacheField = `'$ic_${this.s.inlineCacheCounter++}'`;
    this.s.inlineCacheFields.push(cacheField);
    this.s.w.emit(`ldsfld ${INLINE_CACHE} ${this.s.currentModuleClass}::${cacheField}`);
    this.s.w.emit(`call ${JSV} ${JSV}::GetPropCached(${JSV}, string, ${INLINE_CACHE})`);
  }

  private emitAssignment(expr: { op: string; target: IRExpression; value: IRExpression }): void {
    if (expr.op === "=") {
      // Per spec (13.15.2), the LHS reference is evaluated BEFORE the RHS value.
      // For PropertyAccess/ElementAccess targets, pre-evaluate the base object
      // (and index for ElementAccess) into temp locals before evaluating the RHS.
      // The actual PutValue (which may throw TypeError for null/undefined base)
      // happens after both sides are evaluated.
      const target = this.preEvaluateAssignmentTarget(expr.target);
      this.emit(expr.value);
      this.s.w.emit(`dup`);
      this.emitStoreTarget(target);
    } else {
      // Pre-evaluate LHS target base and index into temp locals
      const target = this.preEvaluateAssignmentTarget(expr.target);
      const binaryOp = expr.op.slice(0, -1);
      this.emit(target);
      this.emit(expr.value);
      const runtimeOps: Record<string, string> = {
        "+": "Add", "-": "Subtract", "*": "Multiply", "/": "Divide", "%": "Remainder",
        "**": "Exponentiate", "|": "BitwiseOr", "&": "BitwiseAnd", "^": "BitwiseXor",
        "<<": "LeftShift", ">>": "SignedRightShift", ">>>": "UnsignedRightShift",
      };
      this.s.w.emit(`call ${JSV} ${JSRT}::${runtimeOps[binaryOp]}(${JSV}, ${JSV})`);
      this.s.w.emit(`dup`);
      this.emitStoreTarget(target);
    }
  }

  /**
   * Pre-evaluate the base (and index for ElementAccess) of a member expression
   * assignment target into temp locals, returning a modified target that uses
   * Identifier references to those temps. This ensures correct left-to-right
   * evaluation order per spec: base and key are evaluated before the RHS value.
   */
  preEvaluateAssignmentTarget(target: IRExpression): IRExpression {
    if (target.kind === "PropertyAccess") {
      const baseTmp = "$lhs_base_" + this.s.w.newLabel("");
      if (!this.s.locals.has(baseTmp)) this.s.addLocal(baseTmp, JSV);
      this.emit(target.object);
      this.s.storeLocal(baseTmp);
      return {
        ...target,
        object: { kind: "Identifier", name: baseTmp, binding: "local" as const, strategy: DYNAMIC },
      };
    }
    if (target.kind === "ElementAccess") {
      const baseTmp = "$lhs_base_" + this.s.w.newLabel("");
      if (!this.s.locals.has(baseTmp)) this.s.addLocal(baseTmp, JSV);
      this.emit(target.object);
      this.s.storeLocal(baseTmp);
      const idxTmp = "$lhs_idx_" + this.s.w.newLabel("");
      if (!this.s.locals.has(idxTmp)) this.s.addLocal(idxTmp, JSV);
      this.emit(target.index);
      this.s.storeLocal(idxTmp);
      return {
        ...target,
        object: { kind: "Identifier", name: baseTmp, binding: "local" as const, strategy: DYNAMIC },
        index: { kind: "Identifier", name: idxTmp, binding: "local" as const, strategy: DYNAMIC },
      };
    }
    return target;
  }

  emitStoreTarget(target: IRExpression): void {
    if (target.kind === "Identifier") {
      // const assignment enforcement — throw TypeError
      if (this.s.constLocals.has(target.name)) {
        this.s.w.emit(`pop`);
        this.s.w.emit(`ldstr "Assignment to constant variable '${escapeILString(target.name)}'"`);
        this.s.w.emit(`newobj instance void [TsClr.Runtime]TsClr.Runtime.CilBinding.JSTypeError::.ctor(string)`);
        this.s.w.emit(`throw`);
        return;
      }
      if (this.s.readsClosure.includes(target.name)) {
        this.emitClosureWrite(target.name);
        return;
      }
      if (this.s.locals.has(target.name)) {
        // Mapped arguments: write to $paramStore (the single source of truth)
        if (this.s.usesMappedArguments && this.s.parameterIndices.has(target.name) && this.s.locals.has("$paramStore")) {
          // Store to $paramStore[i] — this automatically syncs with arguments object
          this.s.storeLocal(target.name); // keep local in sync too
          this.s.loadLocal("$paramStore");
          this.s.w.emit(`ldc.i4 ${this.s.parameterIndices.get(target.name)}`);
          this.s.loadLocal(target.name);
          this.s.w.emit(`stelem ${JSV}`);
        } else {
          if (this.s.staticNumberLocals.has(target.name)) {
            this.s.emitUnboxDouble();
          }
          this.s.storeLocal(target.name);
        }
        if (this.s.capturedVars.has(target.name) && this.s.locals.has("$env")) {
          this.s.loadLocal("$env");
          this.s.w.emit(`ldc.i4 ${this.s.capturedVars.get(target.name)}`);
          this.s.loadLocal(target.name);
          this.s.w.emit(`callvirt instance void ${CLOSURE_ENV}::Set(int32, ${JSV})`);
        }
      } else if (this.s.moduleVarNames.has(target.name)) {
        // TDZ check for let/const writes: loading current value to check TDZ before storing
        if (this.s.moduleTDZVars.has(target.name)) {
          this.s.w.emit(`ldsfld ${JSV} ${this.s.currentModuleClass}::${sanitizeName(target.name)}`);
          this.s.w.emit(`ldstr "${escapeILString(target.name)}"`);
          this.s.w.emit(`call ${JSV} ${JSV}::CheckTDZ(${JSV}, string)`);
          this.s.w.emit(`pop`);
        }
        this.s.w.emit(`stsfld ${JSV} ${this.s.currentModuleClass}::${sanitizeName(target.name)}`);
      } else {
        // Fallback: write to global scope (variable not captured or declared locally)
        if (this.s.isCurrentFunctionStrict || this.s.isModuleStrict) {
          // Strict mode: assignment to undeclared variable throws ReferenceError
          this.s.w.emit(`pop`); // discard the value
          this.s.w.emit(`ldstr "${escapeILString(target.name)} is not defined"`);
          this.s.w.emit(`newobj instance void [TsClr.Runtime]TsClr.Runtime.CilBinding.JSReferenceError::.ctor(string)`);
          this.s.w.emit(`throw`);
        } else {
          const tmp = "$gstore_" + this.s.w.newLabel("");
          if (!this.s.locals.has(tmp)) this.s.addLocal(tmp, JSV);
          this.s.storeLocal(tmp);
          this.s.w.emit(`call class [TsClr.Runtime]TsClr.Runtime.Environment.Realm [TsClr.Runtime]TsClr.Runtime.Environment.Realm::get_Current()`);
          this.s.w.emit(`callvirt instance class [TsClr.Runtime]TsClr.Runtime.CilBinding.JSObject [TsClr.Runtime]TsClr.Runtime.Environment.Realm::get_GlobalObject()`);
          this.s.w.emit(`call ${JSV} ${JSV}::FromObject(class [TsClr.Runtime]TsClr.Runtime.CilBinding.JSObject)`);
          this.s.w.emit(`ldstr "${escapeILString(target.name)}"`);
          this.s.loadLocal(tmp);
          this.s.w.emit(`call bool ${JSV}::SetProp(${JSV}, string, ${JSV})`);
          this.s.w.emit(`pop`);
        }
      }
    } else if (target.kind === "PropertyAccess") {
      const tmp = "$store_tmp_" + this.s.w.newLabel("");
      if (!this.s.locals.has(tmp)) this.s.addLocal(tmp, JSV);
      this.s.storeLocal(tmp);
      this.emit(target.object);
      this.emitPropertyNameLoad(target.property);
      this.s.loadLocal(tmp);
      if (target.property.startsWith("__priv_")) {
        this.s.emitSetPropNonEnum();
      } else if (this.s.isCurrentFunctionStrict || this.s.isModuleStrict) {
        this.s.emitSetPropStrictAndPop();
      } else {
        this.s.emitSetPropAndPop();
      }
    } else if (target.kind === "ElementAccess") {
      const tmp = "$store_tmp_" + this.s.w.newLabel("");
      if (!this.s.locals.has(tmp)) this.s.addLocal(tmp, JSV);
      this.s.storeLocal(tmp);
      this.emit(target.object);
      const isStrict = this.s.isCurrentFunctionStrict || this.s.isModuleStrict;
      if (this.s.isKnownNumeric(target.index)) {
        this.emitAsFloat64(target.index);
        this.s.w.emit(`conv.i4`);
        this.s.loadLocal(tmp);
        this.s.w.emit(`call void ${JSV}::SetElement(${JSV}, int32, ${JSV})`);
      } else {
        this.emit(target.index);
        this.s.loadLocal(tmp);
        if (isStrict) {
          this.s.emitSetPropJSVStrictAndPop();
        } else {
          this.s.emitSetPropJSVAndPop();
        }
      }
      // Note: mapped arguments reverse sync (arguments[i] → parameter) is not
      // implemented because it interacts with Object.defineProperty on arguments
      // in complex ways that cause regressions.
    }
  }

  private emitConditional(expr: { condition: IRExpression; consequent: IRExpression; alternate: IRExpression }): void {
    const altLabel = this.s.w.newLabel("COND_ALT");
    const endLabel = this.s.w.newLabel("COND_END");

    this.emit(expr.condition);
    this.s.emitToBoolean();
    this.s.w.emit(`brfalse ${altLabel}`);
    this.emit(expr.consequent);
    this.s.w.emit(`br ${endLabel}`);
    this.s.w.emit(`${altLabel}:`);
    this.emit(expr.alternate);
    this.s.w.emit(`${endLabel}:`);
  }

  private emitLogical(expr: { op: "&&" | "||" | "??"; left: IRExpression; right: IRExpression }): void {
    const shortCircuit = this.s.w.newLabel("SHORT");

    this.emit(expr.left);
    this.s.w.emit(`dup`);

    if (expr.op === "&&") {
      this.s.emitToBoolean();
      this.s.w.emit(`brfalse ${shortCircuit}`);
    } else if (expr.op === "||") {
      this.s.emitToBoolean();
      this.s.w.emit(`brtrue ${shortCircuit}`);
    } else { // ??
      this.s.w.emit(`call bool ${JSV}::get_IsNullOrUndefined(${JSV})`);
      this.s.w.emit(`brfalse ${shortCircuit}`);
    }

    this.s.w.emit(`pop`);
    this.emit(expr.right);
    this.s.w.emit(`${shortCircuit}:`);
  }

  private emitObjectLiteral(expr: { properties: Array<{ key: string | IRExpression; value: IRExpression; isComputed: boolean; isSpread: boolean; computedKey?: IRExpression | null }> }): void {
    // Count non-spread, non-accessor properties for capacity hint
    const propCount = expr.properties.filter(p => !p.isSpread && typeof p.key === "string"
        && !((p.key as string).startsWith("$getter$") || (p.key as string).startsWith("$setter$"))).length;

    if (propCount > 0) {
      this.s.emitCreateObject(propCount);
    } else {
      this.s.emitCreateObject();
    }

    // Collect getters/setters by property name so we can pair them
    const accessors = new Map<string, { getter?: any; setter?: any; isComputed?: boolean; computedKey?: any }>();
    const normalProps: typeof expr.properties = [];

    for (const prop of expr.properties) {
      if (typeof prop.key === "string" && prop.key.startsWith("$getter$")) {
        const name = prop.key.slice(8);
        if (!accessors.has(name)) accessors.set(name, {});
        const entry = accessors.get(name)!;
        entry.getter = prop.value;
        if (prop.isComputed && prop.computedKey) {
          entry.isComputed = true;
          entry.computedKey = prop.computedKey;
        }
      } else if (typeof prop.key === "string" && prop.key.startsWith("$setter$")) {
        const name = prop.key.slice(8);
        if (!accessors.has(name)) accessors.set(name, {});
        const entry = accessors.get(name)!;
        entry.setter = prop.value;
        if (prop.isComputed && prop.computedKey) {
          entry.isComputed = true;
          entry.computedKey = prop.computedKey;
        }
      } else {
        normalProps.push(prop);
      }
    }

    for (const prop of normalProps) {
      if (prop.isSpread) {
        this.s.w.emit(`dup`);
        this.emit(prop.value);
        this.s.w.emit(`call void ${JSRT}::CopyProperties(${JSOBJ}, ${JSV})`);
        continue;
      }
      // For complex property values (calls, nested objects), emit to a temp
      // local first to avoid deep stack nesting that causes InvalidProgramException.
      const needsTemp = prop.value.kind === "Call" || prop.value.kind === "New"
        || prop.value.kind === "ObjectLiteral" || prop.value.kind === "ArrayLiteral";
      if (needsTemp) {
        const tmpVal = "$objprop_" + this.s.w.newLabel("");
        if (!this.s.locals.has(tmpVal)) this.s.addLocal(tmpVal, JSV);
        this.emit(prop.value);
        this.s.storeLocal(tmpVal);
        this.s.w.emit(`dup`);
        this.s.emitWrapObject();
        if (typeof prop.key === "string") {
          this.emitPropertyNameLoad(prop.key);
          this.s.loadLocal(tmpVal);
          this.s.emitSetPropAndPop();
        } else {
          this.emit(prop.key);
          this.s.loadLocal(tmpVal);
          this.s.emitSetPropJSVAndPop();
        }
      } else {
        this.s.w.emit(`dup`);
        this.s.emitWrapObject();
        if (typeof prop.key === "string") {
          this.emitPropertyNameLoad(prop.key);
          this.emit(prop.value);
          this.s.emitSetPropAndPop();
        } else {
          this.emit(prop.key);
          this.emit(prop.value);
          this.s.emitSetPropJSVAndPop();
        }
      }
    }

    // Emit accessor properties via DefineAccessor runtime call
    for (const [name, acc] of accessors) {
      this.s.w.emit(`dup`);
      this.s.emitWrapObject();
      if (acc.isComputed && acc.computedKey) {
        this.emit(acc.computedKey);
      } else {
        this.s.w.emit(`ldstr "${escapeILString(name)}"`);
      }
      if (acc.getter) {
        this.emit(acc.getter);
      } else {
        this.s.emitLoadUndefined();
      }
      if (acc.setter) {
        this.emit(acc.setter);
      } else {
        this.s.emitLoadUndefined();
      }
      if (acc.isComputed && acc.computedKey) {
        this.s.w.emit(`call void ${JSRT}::DefineAccessorJSV(${JSV}, ${JSV}, ${JSV}, ${JSV})`);
      } else {
        this.s.w.emit(`call void ${JSRT}::DefineAccessor(${JSV}, string, ${JSV}, ${JSV})`);
      }
    }

    // Wrap the final JSObject to JSValue
    this.s.emitWrapObject();
  }

  private emitArrayLiteral(expr: { elements: (IRExpression | null)[] }): void {
    const hasSpread = expr.elements.some(e => e && e.kind === "Spread");

    if (!hasSpread) {
      // Optimized path: build a JSValue[] then call Realm.CreateArray(JSValue[])
      const arrTmp = "$arr_" + this.s.w.newLabel("");
      this.s.addLocal(arrTmp, `${JSV}[]`);

      this.s.w.emit(`ldc.i4 ${expr.elements.length}`);
      this.s.emitNewJSValueArray();
      this.s.storeLocal(arrTmp);

      for (let i = 0; i < expr.elements.length; i++) {
        this.s.loadLocal(arrTmp);
        this.s.w.emit(`ldc.i4 ${i}`);
        if (expr.elements[i]) {
          this.emit(expr.elements[i]!);
        } else {
          this.s.emitLoadUndefined();
        }
        this.s.w.emit(`stelem ${JSV}`);
      }

      this.s.emitRealmCurrent();
      this.s.loadLocal(arrTmp);
      this.s.emitCreateArrayFromElements();
      this.s.emitWrapObject();
      return;
    }

    // Fallback path for arrays with spread elements
    this.s.emitCreateArray();

    for (const elem of expr.elements) {
      this.s.w.emit(`dup`);
      if (elem && elem.kind === "Spread") {
        this.emit(elem.argument);
        this.s.w.emit(`call void ${JSRT}::SpreadIntoArray(${JSARR}, ${JSV})`);
      } else if (elem) {
        this.emit(elem);
        this.s.emitArrayPush();
      } else {
        this.s.emitLoadUndefined();
        this.s.emitArrayPush();
      }
    }

    // Wrap the final JSArray to JSValue
    this.s.emitWrapObject();
  }

  private emitFunctionExpression(expr: { name: string | null; params: IRParam[]; body: IRStatement[]; isArrow: boolean; isGenerator?: boolean; isAsync?: boolean; isStrict?: boolean; closureCaptures: string[] }): void {
    const lambdaName = `$lambda_${expr.name ?? ""}_${this.s.functionCounter++}`;

    // Build closure slot map for this lambda
    let lambdaSlotMap: Map<string, number> | undefined;
    if (expr.closureCaptures && expr.closureCaptures.length > 0) {
      lambdaSlotMap = new Map();
      for (const name of expr.closureCaptures) {
        if (this.s.capturedVars.has(name)) {
          lambdaSlotMap.set(name, this.s.capturedVars.get(name)!);
        }
      }
    }

    this.s.pendingFunctions.push({
      name: lambdaName,
      decl: {
        kind: "FunctionDecl",
        name: lambdaName,
        params: expr.params,
        body: expr.body,
        isArrow: expr.isArrow,
        isGenerator: !!expr.isGenerator, isAsync: !!expr.isAsync, isStrict: expr.isStrict,
        closureCaptures: expr.closureCaptures || [],
        strategy: DYNAMIC,
      },
      closureSlotMap: lambdaSlotMap,
    });

    const hasClosure = expr.closureCaptures && expr.closureCaptures.length > 0 && this.s.capturedVars.size > 0;

    this.s.w.emit(`ldnull`);
    this.s.w.emit(`ldftn ${JSV} ${this.s.currentModuleClass}::${sanitizeName(lambdaName)}(${JSV}, ${JSV}[])`);
    this.s.w.emit(`newobj instance void ${FUNC3}::.ctor(object, native int)`);
    this.s.w.emit(`ldstr "${escapeILString(expr.name ?? "")}"`);
    this.s.w.emit(`ldc.i4 ${expectedArgumentCount(expr.params)}`);
    this.s.emitNewJSFunctionFromStack();

    // Mark arrow functions as non-constructable
    if (expr.isArrow) {
      this.s.emitMarkArrow();
    }

    // Mark generator functions as non-constructable
    if (expr.isGenerator) {
      this.s.w.emit(`dup`);
      this.s.w.emit(`ldc.i4.1`);
      this.s.w.emit(`callvirt instance void [TsClr.Runtime]TsClr.Runtime.CilBinding.JSFunction::set_IsGenerator(bool)`);
    }

    if (hasClosure) {
      this.s.w.emit(`dup`);
      this.s.loadLocal("$env");
      this.s.w.emit(`callvirt instance void ${JSFN}::set_ClosureEnv(${CLOSURE_ENV})`);
    }

    // Wrap JSFunction to JSValue
    this.s.emitWrapObject();
  }

  private emitTemplateLiteral(expr: { quasis: string[]; expressions: IRExpression[]; strategy?: any }): void {
    this.s.w.emit(`ldstr "${escapeILString(expr.quasis[0])}"`);
    for (let i = 0; i < expr.expressions.length; i++) {
      this.emit(expr.expressions[i]);
      this.s.w.emit(`call string ${JSV}::ToStr(${JSV})`);
      this.s.w.emit(`call string ${SYS_STRING}::Concat(string, string)`);
      if (expr.quasis[i + 1]) {
        this.s.w.emit(`ldstr "${escapeILString(expr.quasis[i + 1])}"`);
        this.s.w.emit(`call string ${SYS_STRING}::Concat(string, string)`);
      }
    }
    if (expr.strategy?.mode !== "static") {
      this.s.emitBoxString();
    }
  }

  /** Emit a JSValue[] from expressions. Array left on stack. */
  emitJSValueArray(exprs: IRExpression[]): void {
    this.s.w.emit(`ldc.i4 ${exprs.length}`);
    this.s.emitNewJSValueArray();
    for (let i = 0; i < exprs.length; i++) {
      this.s.w.emit(`dup`);
      this.s.w.emit(`ldc.i4 ${i}`);
      this.emit(exprs[i]);
      this.s.w.emit(`stelem ${JSV}`);
    }
  }

  /** Emit a CallFuncN call. Stack must have [func, thisArg] already. */
  emitCallFuncN(argCount: number): void {
    const callNames = ["CallFunc0", "CallFunc1", "CallFunc2", "CallFunc3", "CallFunc4", "CallFunc5", "CallFunc6"];
    const params = [JSV, JSV, ...Array(argCount).fill(JSV)].join(", ");
    this.s.w.emit(`call ${JSV} ${JSV}::${callNames[argCount]}(${params})`);
  }

  // === Static/dynamic boundary conversion ===

  /** Emit expression and ensure the result is a raw float64 on the stack */
  emitAsFloat64(expr: IRExpression): void {
    if (this.s.currentFastVariant) {
      this.emitRaw(expr);
      return;
    }
    if (this.s.isEffectivelyFloat64(expr)) {
      this.emitRaw(expr);
      return;
    }
    this.emit(expr);
    this.s.emitUnboxDouble();
  }

  /** Emit expression and ensure the result is a raw string on the stack */
  emitAsString(expr: IRExpression): void {
    if (expr.strategy?.mode === "static" && expr.strategy.clrType === "string") {
      this.emitRaw(expr);
    } else {
      this.emit(expr);
      this.s.w.emit(`call string ${JSV}::ToStr(${JSV})`);
    }
  }

  /** Emit expression and ensure the result is a JSValue on the stack */
  emitAsJSValue(expr: IRExpression): void {
    this.emit(expr);
  }
}
