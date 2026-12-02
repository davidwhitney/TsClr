/**
 * Shared mutable state for all emitter handlers.
 * This is the single source of truth for locals, closures, flags, and the IL writer.
 */

import { ILWriter, escapeILString, sanitizeName } from "./il-writer";
import { JSV, JSOBJ, JSARR, REALM, CLOSURE_ENV, FUNC3, JSFN } from "./constants";
import type { IRExpression, IRFunctionDecl, IRStatement } from "../ir/nodes";

export class EmitState {
  // === Core / IL Writer ===
  w: ILWriter = new ILWriter();
  assemblyName: string;
  modules: any[] = []; // IRModule[]

  // === Module Context ===
  currentModuleClass = "";
  moduleVarNames = new Set<string>();
  /** Module-level let/const names that need TDZ checks on read */
  moduleTDZVars = new Set<string>();
  /** Names that are function declarations (safe to devirtualize calls to) */
  functionDeclNames = new Set<string>();
  /** Maps method names to "file:line" source locations for runtime stack traces */
  sourceMap = new Map<string, string>();
  importBindings = new Map<string, { moduleClass: string; exportName: string; isNative?: boolean; source?: string }>();
  isInModuleInit = false;
  isModuleStrict = false;
  /** Maps raw module file names/paths to fully qualified class names */
  moduleNameLookup = new Map<string, string>();
  /** Maps absolute file path (without extension) → class name for precise resolution */
  moduleFileMap = new Map<string, string>();

  // === Function State ===
  isCurrentFunctionStrict = false;
  functionCounter = 0;
  pendingFunctions: { name: string; decl: IRFunctionDecl; closureSlotMap?: Map<string, number> }[] = [];
  currentFunctionName: string | null = null;
  currentFastVariant = false;
  allowFloat64Promotion = false;
  /** Set to true for async/generator functions to disable float64 promotion */
  disableFloat64Promotion = false;

  // === Parameter / Arguments State ===
  /** Parameter name → index mapping for mapped arguments sync (non-strict only) */
  parameterIndices = new Map<string, number>();
  /** Whether the current function uses mapped arguments ($paramStore) */
  usesMappedArguments = false;
  /** Parameter names that are currently in TDZ (during default value evaluation) */
  paramTDZVars = new Set<string>();

  // === Local Variable Tracking ===
  constLocals = new Set<string>();
  locals = new Map<string, number>();
  localCount = 0;
  currentLocals: string[] = [];
  currentMaxStack = 16;
  staticNumberLocals = new Set<string>();

  // === Closure State ===
  capturedVars = new Map<string, number>();
  readsClosure: string[] = [];
  closureSlotMap = new Map<string, number>();
  pendingClosureSlotMap: Map<string, number> | undefined;

  // === Loop State (for/while/break/continue) ===
  loopBreakStack: string[] = [];
  loopContinueStack: string[] = [];
  labeledLoops = new Map<string, { breakLabel: string; continueLabel: string }>();

  // === Try/Catch/Finally State ===
  tryDepth = 0;
  finallyDepth = 0;
  inFinallyRewrite = false; // When true, returns in try body should also set $hasPendingReturn
  returnLabel: string | null = null;

  // === Class State ===
  currentSuperClassName: string | null = null;

  // === Inline Cache / Property Constants ===
  inlineCacheCounter = 0;
  inlineCacheFields: string[] = [];
  deferredStaticFields: string[] = [];
  propertyNameConstants = new Map<string, string>();

  /** Resolve an import specifier relative to the importing module's file path */
  resolveModuleClass(specifier: string, parentFileName: string | undefined): string | undefined {
    // 1. Try direct lookup (for absolute paths, module names)
    const direct = this.moduleNameLookup.get(specifier);
    if (direct) return direct;

    // 2. For relative specifiers, resolve against the parent's directory
    if (parentFileName && (specifier.startsWith("./") || specifier.startsWith("../"))) {
      const path = require("path");
      const parentDir = path.dirname(parentFileName);
      const resolved = path.resolve(parentDir, specifier).replace(/\.(ts|js|tsx|jsx)$/, "");
      const fromFileMap = this.moduleFileMap.get(resolved);
      if (fromFileMap) return fromFileMap;
      // Try with normalized slashes
      const normalized = resolved.replace(/\\/g, "/");
      const fromNormalized = this.moduleFileMap.get(normalized);
      if (fromNormalized) return fromNormalized;
    }

    // 3. Fallback: strip prefixes and try basename/partial match
    const stripped = specifier.replace(/^\.\//, "").replace(/\.\.\//g, "").replace(/\.(ts|js|tsx|jsx)$/, "");
    return this.moduleNameLookup.get(stripped)
        ?? this.moduleNameLookup.get(stripped.split("/").pop()!);
  }

  // === Cross-handler References (set by orchestrator after construction) ===
  statements!: StatementHandler;
  expressions!: ExpressionHandler;
  functions!: FunctionHandler;

  constructor(assemblyName: string) {
    this.assemblyName = assemblyName;
  }

  // === Local management ===

  addLocal(name: string, type: string): number {
    const idx = this.localCount++;
    this.locals.set(name, idx);
    this.currentLocals.push(type);
    return idx;
  }

  loadLocal(name: string): void {
    const idx = this.locals.get(name);
    if (idx === undefined) throw new Error(`Unknown local: ${name}`);
    this.w.emit(`ldloc ${idx}`);
  }

  storeLocal(name: string): void {
    const idx = this.locals.get(name);
    if (idx === undefined) throw new Error(`Unknown local: ${name}`);
    this.w.emit(`stloc ${idx}`);
  }

  resetLocals(): void {
    this.locals = new Map();
    this.localCount = 0;
    this.currentLocals = [];
    this.staticNumberLocals = new Set();
  }

  emitToBoolean(): void {
    this.w.emit(`call bool ${JSV}::ToBool(${JSV})`);
  }

  /** Wrap a JSObject (class) on the stack into a JSValue (valuetype) */
  emitWrapObject(): void {
    this.w.emit(`call ${JSV} ${JSV}::FromObject(${JSOBJ})`);
  }

  /** Wrap a JSArray (class) on the stack into a JSValue (valuetype) */
  emitWrapArray(): void {
    this.w.emit(`call ${JSV} ${JSV}::FromObject(${JSOBJ})`);
  }

  /** Load JSValue.Undefined onto the stack */
  emitLoadUndefined(): void {
    this.w.emit(`ldsfld ${JSV} ${JSV}::Undefined`);
  }

  /** Load JSValue.Null onto the stack */
  emitLoadNull(): void {
    this.w.emit(`ldsfld ${JSV} ${JSV}::Null`);
  }

  /** Load JSValue.True onto the stack */
  emitLoadTrue(): void {
    this.w.emit(`ldsfld ${JSV} ${JSV}::True`);
  }

  /** Load JSValue.False onto the stack */
  emitLoadFalse(): void {
    this.w.emit(`ldsfld ${JSV} ${JSV}::False`);
  }

  /** Push Realm.Current onto stack */
  emitRealmCurrent(): void {
    this.w.emit(`call class ${REALM} ${REALM}::get_Current()`);
  }

  /** Realm.Current.CreateObject() — leaves JSObject on stack */
  emitCreateObject(capacity?: number): void {
    this.emitRealmCurrent();
    if (capacity !== undefined && capacity > 0) {
      this.w.emit(`ldc.i4 ${capacity}`);
      this.w.emit(`callvirt instance ${JSOBJ} ${REALM}::CreateObject(int32)`);
    } else {
      this.w.emit(`callvirt instance ${JSOBJ} ${REALM}::CreateObject()`);
    }
  }

  /** Realm.Current.CreateArray() — leaves JSArray on stack */
  emitCreateArray(): void {
    this.emitRealmCurrent();
    this.w.emit(`callvirt instance ${JSARR} ${REALM}::CreateArray()`);
  }

  /** Realm.Current.CreateArray(JSValue[]) — leaves JSArray on stack, expects JSValue[] on stack */
  emitCreateArrayFromElements(): void {
    this.w.emit(`callvirt instance ${JSARR} ${REALM}::CreateArray(${JSV}[])`);
  }

  /** Box a float64 on stack to JSValue via FromDouble */
  emitBoxDouble(): void {
    this.w.emit(`call ${JSV} ${JSV}::FromDouble(float64)`);
  }

  /** Box a string on stack to JSValue via FromString */
  emitBoxString(): void {
    this.w.emit(`call ${JSV} ${JSV}::FromString(string)`);
  }

  /** Box a bool (int32) on stack to JSValue via FromBool */
  emitBoxBool(): void {
    this.w.emit(`call ${JSV} ${JSV}::FromBool(bool)`);
  }

  /** Unbox JSValue to float64 via ToNum */
  emitUnboxDouble(): void {
    this.w.emit(`call float64 ${JSV}::ToNum(${JSV})`);
  }

  /** Unbox JSValue to string via ToStr */
  emitUnboxString(): void {
    this.w.emit(`call string ${JSV}::ToStr(${JSV})`);
  }

  /** Call SetProp(JSValue, string, JSValue) and pop the bool result. */
  emitSetPropAndPop(): void {
    this.w.emit(`call bool ${JSV}::SetProp(${JSV}, string, ${JSV})`);
    this.w.emit(`pop`);
  }

  /** Strict mode SetProp — throws TypeError on failure. Used for user assignment expressions. */
  emitSetPropStrictAndPop(): void {
    this.w.emit(`call bool ${JSV}::SetPropStrict(${JSV}, string, ${JSV})`);
    this.w.emit(`pop`);
  }

  /** SetProp as non-enumerable (for class prototype methods) — stack: [obj, name, value] */
  emitSetPropNonEnum(): void {
    this.w.emit(`call void ${JSV}::SetPropNonEnum(${JSV}, string, ${JSV})`);
  }

  /** Call SetPropNonEnumJSV(JSValue, JSValue, JSValue) for computed class methods */
  emitSetPropNonEnumJSV(): void {
    this.w.emit(`call void ${JSV}::SetPropNonEnumJSV(${JSV}, ${JSV}, ${JSV})`);
  }

  /** Call SetPropJSV(JSValue, JSValue, JSValue) and pop the bool result */
  emitSetPropJSVAndPop(): void {
    this.w.emit(`call bool ${JSV}::SetPropJSV(${JSV}, ${JSV}, ${JSV})`);
    this.w.emit(`pop`);
  }

  /** Strict mode SetPropJSV — throws TypeError on failure. Used for user assignment expressions. */
  emitSetPropJSVStrictAndPop(): void {
    this.w.emit(`call bool ${JSV}::SetPropJSVStrict(${JSV}, ${JSV}, ${JSV})`);
    this.w.emit(`pop`);
  }

  /** Push a value onto a JSArray on the stack (dup array first) */
  emitArrayPush(): void {
    this.w.emit(`callvirt instance void ${JSARR}::Push(${JSV})`);
  }

  /** Emit SetPrototype on a JSObject. Stack must have [obj, protoValue]. */
  emitSetPrototype(): void {
    this.w.emit(`callvirt instance void ${JSOBJ}::SetPrototype(${JSV})`);
  }

  /** Emit newobj JSFunction(Func3, string, int32). Stack must have [func3, name, length]. */
  emitNewJSFunctionFromStack(): void {
    this.w.emit(`newobj instance void [TsClr.Runtime]TsClr.Runtime.CilBinding.JSFunction::.ctor(${FUNC3}, string, int32)`);
  }

  /** Mark the JSFunction on top of stack as an arrow function (non-constructable) and bind this */
  emitMarkArrow(): void {
    this.w.emit(`dup`);
    this.w.emit(`ldc.i4.1`);
    this.w.emit(`callvirt instance void ${JSFN}::set_IsArrow(bool)`);
    // Bind lexical `this` for arrow functions
    this.w.emit(`dup`);
    if (this.locals.has("this")) {
      this.loadLocal("this");
    } else if (this.isInModuleInit) {
      // Module-level: this is globalThis
      this.emitRealmCurrent();
      this.w.emit(`callvirt instance class [TsClr.Runtime]TsClr.Runtime.CilBinding.JSObject [TsClr.Runtime]TsClr.Runtime.Environment.Realm::get_GlobalObject()`);
      this.emitWrapObject();
    } else {
      this.w.emit(`ldarg.0`);
    }
    this.w.emit(`newobj instance void valuetype [System.Runtime]System.Nullable\`1<${JSV}>::.ctor(!0)`);
    this.w.emit(`callvirt instance void ${JSFN}::set_BoundThisValue(valuetype [System.Runtime]System.Nullable\`1<${JSV}>)`);
  }

  /** Emit newarr JSValue. Stack must have count (int32). */
  emitNewJSValueArray(): void {
    this.w.emit(`newarr [TsClr.Runtime]TsClr.Runtime.CilBinding.JSValue`);
  }

  syncVarToEnv(name: string): void {
    this.loadLocal("$env");
    this.w.emit(`ldc.i4 ${this.capturedVars.get(name)}`);
    this.loadLocal(name);
    this.w.emit(`callvirt instance void ${CLOSURE_ENV}::Set(int32, ${JSV})`);
  }

  // === Type Promotion Helpers ===

  canPromoteToFloat64(name: string, strategy: any): boolean {
    return !this.disableFloat64Promotion
      && strategy?.mode === "static"
      && strategy?.clrType === "float64"
      && !this.moduleVarNames.has(name)
      && !this.capturedVars.has(name)
      && !this.locals.has(name);
  }

  isEffectivelyFloat64(expr: IRExpression): boolean {
    if (expr.kind === "Literal" && expr.strategy?.mode === "static" && expr.strategy.clrType === "float64") return true;
    if (expr.kind === "BinaryOp" && expr.strategy?.mode === "static" && expr.strategy.clrType === "float64") return true;
    if (expr.kind === "UnaryOp" && expr.strategy?.mode === "static" && expr.strategy.clrType === "float64") return true;
    if (expr.kind === "Identifier" && this.staticNumberLocals.has((expr as any).name)) return true;
    return false;
  }

  /** Check if an expression is known to be numeric (stored as JSValue but guaranteed number type) */
  isKnownNumeric(expr: IRExpression): boolean {
    if (this.isEffectivelyFloat64(expr)) return true;
    if (expr.strategy?.mode === "static" && expr.strategy.clrType === "float64") return true;
    return false;
  }

  /**
   * Create a JSFunction from a module-level static method.
   * Emits: ldnull, ldftn, newobj Func3, ldstr name, ldc.i4 length, newobj JSFunction
   * Leaves JSFunction (as JSObject) on stack.
   */
  emitCreateJSFunction(moduleClass: string, methodName: string, jsName: string, paramCount: number): void {
    this.w.emit(`ldnull`);
    this.w.emit(`ldftn ${JSV} ${moduleClass}::${sanitizeName(methodName)}(${JSV}, ${JSV}[])`);
    this.w.emit(`newobj instance void ${FUNC3}::.ctor(object, native int)`);
    this.w.emit(`ldstr "${escapeILString(jsName)}"`);
    this.w.emit(`ldc.i4 ${paramCount}`);
    this.emitNewJSFunctionFromStack();
  }

  /**
   * Execute a block of emission with a deferred body writer.
   * Handles the save-parent-writer / create-body-writer / restore / write-header pattern.
   */
  emitWithDeferredBody(emitBody: () => void): { bodyLines: string[] } {
    const parentWriter = this.w;
    const bodyWriter = new ILWriter();
    this.w = bodyWriter;
    emitBody();
    this.w = parentWriter;
    return { bodyLines: bodyWriter.toString().split("\n").filter(l => l.length > 0) };
  }

  /**
   * Write a CIL method with header and deferred body lines.
   */
  emitMethodWithBody(signature: string, bodyLines: string[]): void {
    const sigLines = signature.split("\n");
    for (const line of sigLines) {
      this.w.emit(line);
    }
    this.w.emit(`{`);
    this.w.indent();
    this.w.emit(`.maxstack ${this.currentMaxStack}`);
    if (this.currentLocals.length > 0) {
      const decls = this.currentLocals.map((t, i) => `${t} V_${i}`).join(", ");
      this.w.emit(`.locals init (${decls})`);
    }
    this.w.emitBlank();
    for (const line of bodyLines) {
      this.w.emit(line);
    }
    this.w.dedent();
    this.w.emit(`}`);
    this.w.emitBlank();
  }

  /**
   * Extract a parameter from args array with bounds check and optional default value.
   * Emits the standard ldarg.1/ldlen/bgt/ldelem pattern.
   */
  emitExtractParam(index: number, defaultValue: IRExpression | undefined, expressions: ExpressionHandler): void {
    this.w.emit(`ldarg.1`);
    this.w.emit(`ldlen`);
    this.w.emit(`conv.i4`);
    this.w.emit(`ldc.i4 ${index}`);
    const hasArg = this.w.newLabel("HAS_ARG");
    const endArg = this.w.newLabel("END_ARG");
    this.w.emit(`bgt ${hasArg}`);
    this.emitLoadUndefined();
    if (defaultValue) {
      this.w.emit(`pop`);
      expressions.emit(defaultValue);
    }
    this.w.emit(`br ${endArg}`);
    this.w.emit(`${hasArg}:`);
    this.w.emit(`ldarg.1`);
    this.w.emit(`ldc.i4 ${index}`);
    this.w.emit(`ldelem ${JSV}`);
    if (defaultValue) {
      this.w.emit(`dup`);
      this.w.emit(`ldfld valuetype [TsClr.Runtime]TsClr.Runtime.CilBinding.JSType ${JSV}::Type`);
      this.w.emit(`ldc.i4.0`);
      const notUndef = this.w.newLabel("NOT_UNDEF");
      this.w.emit(`bne.un ${notUndef}`);
      this.w.emit(`pop`);
      expressions.emit(defaultValue);
      this.w.emit(`${notUndef}:`);
    }
    this.w.emit(`${endArg}:`);
  }

  prescanLocals(stmts: IRStatement[]): void {
    for (const stmt of stmts) {
      if (!stmt) continue;
      if (stmt.kind === "VarDecl") {
        if (stmt.blockScoped) continue; // block-scoped vars get locals on-demand in emitVarDecl
        // Module vars get static fields in module init, but inside functions they need locals
        if (this.moduleVarNames.has(stmt.name) && this.isInModuleInit) continue;
        if (this.canPromoteToFloat64(stmt.name, stmt.strategy) && stmt.init) continue;
        if (!this.locals.has(stmt.name)) this.addLocal(stmt.name, JSV);
      } else if (stmt.kind === "Block") {
        this.prescanLocals(stmt.body);
      } else if (stmt.kind === "If") {
        this.prescanLocals([stmt.then]);
        if (stmt.else_) this.prescanLocals([stmt.else_]);
      } else if (stmt.kind === "For") {
        if (stmt.init) this.prescanLocals([stmt.init]);
        if (stmt.body) this.prescanLocals([stmt.body]);
      } else if (stmt.kind === "While" || stmt.kind === "DoWhile") {
        if ((stmt as any).body) this.prescanLocals([(stmt as any).body]);
      } else if (stmt.kind === "TryCatchFinally") {
        if (stmt.catchParam && !this.locals.has(stmt.catchParam)) this.addLocal(stmt.catchParam, JSV);
        if ((stmt as any).tryBody) this.prescanLocals((stmt as any).tryBody);
        if ((stmt as any).catchBody) this.prescanLocals((stmt as any).catchBody);
        if ((stmt as any).finallyBody) this.prescanLocals((stmt as any).finallyBody);
      } else if (stmt.kind === "ForOf" && stmt.variable) {
        if (!this.locals.has(stmt.variable)) this.addLocal(stmt.variable, JSV);
      } else if (stmt.kind === "FunctionDecl") {
        if (!this.locals.has(stmt.name)) this.addLocal(stmt.name, JSV);
      } else if (stmt.kind === "ClassDecl") {
        if (!this.locals.has(stmt.name)) this.addLocal(stmt.name, JSV);
      }
    }
  }

  isPureNumericBody(body: IRStatement[], funcName: string): boolean {
    return body.every(s => this.isPureNumericStmt(s, funcName));
  }

  private isPureNumericStmt(stmt: IRStatement, fn: string): boolean {
    switch (stmt.kind) {
      case "Return": return !stmt.value || this.isPureNumericExpr(stmt.value, fn);
      case "If": return this.isPureNumericExpr(stmt.condition, fn)
        && this.isPureNumericStmt(stmt.then, fn) && (!stmt.else_ || this.isPureNumericStmt(stmt.else_, fn));
      case "Block": return stmt.body.every(s => this.isPureNumericStmt(s, fn));
      // A local named like a module binding is stored boxed, which $fast cannot read.
      case "VarDecl": return !this.moduleVarNames.has(stmt.name)
        && (!stmt.init || this.isPureNumericExpr(stmt.init, fn));
      // TODO: For/While/DoWhile in $fast need assignment/update emission fixes
      // case "For": ...
      // case "While": ...
      // case "ExpressionStmt": ...
      default: return false;
    }
  }

  private isPureNumericExpr(expr: IRExpression, fn: string): boolean {
    switch (expr.kind) {
      case "Literal": return typeof expr.value === "number" || typeof expr.value === "boolean";
      case "Identifier": return true;
      case "BinaryOp": return this.isPureNumericExpr(expr.left, fn) && this.isPureNumericExpr(expr.right, fn);
      case "UnaryOp": return this.isPureNumericExpr(expr.operand, fn);
      case "Conditional": return this.isPureNumericExpr(expr.condition, fn)
        && this.isPureNumericExpr(expr.consequent, fn) && this.isPureNumericExpr(expr.alternate, fn);
      case "Call": return expr.callee.kind === "Identifier" && (expr.callee as any).name === fn
        && expr.args.every(a => this.isPureNumericExpr(a, fn));
      default: return false;
    }
  }
}

/** Check if a function body references the 'arguments' identifier (non-recursively into nested functions) */
/** ES §9.2.4: ExpectedArgumentCount — params before first with default/rest */
export function expectedArgumentCount(params: { defaultValue: any; isRest: boolean }[]): number {
  let count = 0;
  for (const p of params) {
    if (p.isRest || p.defaultValue) break;
    count++;
  }
  return count;
}

export function referencesArguments(stmts: IRStatement[]): boolean {
  for (const s of stmts) {
    if (!s) continue;
    if (exprRefsArgs(s)) return true;
  }
  return false;
}

function exprRefsArgs(node: any): boolean {
  if (!node || typeof node !== "object") return false;
  if (node.kind === "Identifier" && node.name === "arguments") return true;
  // Don't recurse into nested function/class bodies
  if (node.kind === "Function" || node.kind === "FunctionDecl" || node.kind === "ClassDecl") return false;
  for (const key of Object.keys(node)) {
    if (key === "strategy" || key === "loc") continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === "object" && exprRefsArgs(item)) return true;
      }
    } else if (val && typeof val === "object" && exprRefsArgs(val)) {
      return true;
    }
  }
  return false;
}

// Forward-declared handler types to avoid circular imports
export interface StatementHandler {
  emit(stmt: IRStatement): void;
}
export interface ExpressionHandler {
  emit(expr: IRExpression): void;
  emitRaw(expr: IRExpression): void;
  emitAsFloat64(expr: IRExpression): void;
  emitAsString(expr: IRExpression): void;
  emitAsJSValue(expr: IRExpression): void;
  emitStoreTarget(target: IRExpression): void;
  preEvaluateAssignmentTarget(target: IRExpression): IRExpression;
}
export interface FunctionHandler {
  emitModuleFunction(fn: IRFunctionDecl): void;
}
