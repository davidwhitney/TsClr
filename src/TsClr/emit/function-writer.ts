/**
 * Function lifecycle emission handler.
 * Extracted from emitter.ts — pure mechanical refactoring.
 */

import type { IRExpression, IRStatement, IRFunctionDecl } from "../ir/nodes";
import { ILWriter, sanitizeName } from "./il-writer";
import { JSV, JSRT, JSFN, CLOSURE_ENV } from "./constants";
import { EmitState, type FunctionHandler, referencesArguments } from "./emit-state";
import { findCapturedVars, hasNestedFunctions } from "./closure-analysis";

/** Saved parent state that must be restored after emitting a function */
interface SavedParentState {
  capturedVars: Map<string, number>;
  readsClosure: string[];
  closureSlotMap: Map<string, number>;
  functionName: string | null;
  disableFloat64: boolean;
  functionStrict: boolean;
  parameterIndices: Map<string, number>;
  usesMappedArgs: boolean;
  constLocals: Set<string>;
  paramTDZVars: Set<string>;
}

export class FunctionWriter implements FunctionHandler {
  constructor(private s: EmitState) {}

  emitModuleFunction(fn: IRFunctionDecl): void {
    // Record source location for runtime stack traces
    if (fn.loc) {
      this.s.sourceMap.set(fn.name, `${fn.loc.file}:${fn.loc.line}`);
    }

    const saved = this.saveParentState(fn);

    // Deferred locals: emit body first, then write header with all locals
    const { bodyLines } = this.s.emitWithDeferredBody(() => {
      const { hasAnyDefault, needsMappedArgs } = this.setupFunctionLocals(fn);

      this.emitParamExtraction(fn, hasAnyDefault, needsMappedArgs);
      this.emitArgumentsObject(fn, hasAnyDefault, needsMappedArgs);
      this.emitClosureSync(fn);
      this.emitFunctionBody(fn);
    });

    this.restoreParentState(saved);

    // Write the method with header
    const sig = `.method public hidebysig static ${JSV}\n  ${sanitizeName(fn.name)}(${JSV} 'thisArg', ${JSV}[] 'args') cil managed`;
    this.s.emitMethodWithBody(sig, bodyLines);

    // === Generate $fast typed variant (pure numeric body -> all-float64) ===
    const allParamsNumber = fn.params.length > 0
      && fn.params.every(p => p.strategy?.mode === "static" && p.strategy?.clrType === "float64" && !p.isRest)
      && fn.closureCaptures.length === 0
      && this.s.moduleVarNames.has(fn.name)
      && !fn.name.startsWith("$")
      && this.s.isPureNumericBody(fn.body, fn.name);

    if (allParamsNumber) {
      this.emitFastVariant(fn);
    }

    // === Generate $typed variant (typed params, normal body) ===
    const bodyHasInnerFunctions = fn.body.some(s => hasNestedFunctions(s));
    const hasTypedParams = !allParamsNumber  // don't duplicate if $fast exists
      && fn.params.length > 0
      && fn.params.every(p => p.strategy?.mode === "static" && p.strategy?.clrType === "float64" && !p.isRest)
      && fn.closureCaptures.length === 0
      && !bodyHasInnerFunctions
      && this.s.moduleVarNames.has(fn.name)
      && !fn.name.startsWith("$")
      && !fn.isAsync && !fn.isGenerator;

    if (hasTypedParams) {
      this.emitTypedVariant(fn);
    }
  }

  // === Private helpers for emitModuleFunction ===

  /** Save parent state before entering a new function scope */
  private saveParentState(fn: IRFunctionDecl): SavedParentState {
    const saved: SavedParentState = {
      capturedVars: this.s.capturedVars,
      readsClosure: this.s.readsClosure,
      closureSlotMap: this.s.closureSlotMap,
      functionName: this.s.currentFunctionName,
      disableFloat64: this.s.disableFloat64Promotion,
      functionStrict: this.s.isCurrentFunctionStrict,
      parameterIndices: this.s.parameterIndices,
      usesMappedArgs: this.s.usesMappedArguments,
      constLocals: this.s.constLocals,
      paramTDZVars: this.s.paramTDZVars,
    };
    this.s.constLocals = new Set();
    this.s.currentFunctionName = fn.name;
    this.s.isCurrentFunctionStrict = !!fn.isStrict;
    this.s.disableFloat64Promotion = fn.isAsync || fn.isGenerator;
    this.s.allowFloat64Promotion = this.s.moduleVarNames.has(fn.name) && !fn.name.startsWith("$")
      && fn.closureCaptures.length === 0 && fn.params.length > 0
      && fn.params.every(p => p.strategy?.mode === "static" && p.strategy?.clrType === "float64" && !p.isRest)
      && this.s.isPureNumericBody(fn.body, fn.name);
    return saved;
  }

  /** Set up locals, prescan, closure analysis. Returns flags needed by later phases. */
  private setupFunctionLocals(fn: IRFunctionDecl): { hasAnyDefault: boolean; needsMappedArgs: boolean } {
    const parentCapturedVars = this.s.capturedVars;

    this.s.locals = new Map();
    this.s.localCount = 0;
    this.s.currentLocals = [];
    this.s.staticNumberLocals = new Set();
    this.s.paramTDZVars = new Set();

    // Determine which of this function's variables are captured by inner functions
    this.s.capturedVars = new Map();
    findCapturedVars(fn.body, this.s.capturedVars);

    // Determine which variables this function captures from its outer scope
    this.s.readsClosure = fn.closureCaptures || [];

    // Build closure slot map
    if (this.s.pendingClosureSlotMap) {
      this.s.closureSlotMap = this.s.pendingClosureSlotMap;
    } else {
      this.s.closureSlotMap = new Map();
      for (const name of this.s.readsClosure) {
        if (parentCapturedVars.has(name)) {
          this.s.closureSlotMap.set(name, parentCapturedVars.get(name)!);
        }
      }
    }

    // Early check for mapped arguments (needed before param type decisions)
    // ES §9.2.12: mapped args only when strict=false, arrow=false, simpleParameterList=true
    // Simple parameter list = no defaults, no destructuring, no rest
    const nonRestParams = fn.params.filter(p => !p.isRest);
    const isSimpleParams = fn.params.every(p => !p.isRest && !p.defaultValue && !p.name.startsWith("$p"));
    const needsMappedArgs = !fn.isArrow && !fn.isStrict && isSimpleParams
      && nonRestParams.length > 0 && referencesArguments(fn.body);
    this.s.usesMappedArguments = needsMappedArgs;

    // Reserve locals for parameters — promote typed number params to float64
    // Skip float64 promotion for mapped arguments (paramStore uses JSValue[])
    // Also skip when any param has a default (needed for TDZ sentinel storage)
    const hasAnyDefault = fn.params.some(p => p.defaultValue && !p.isRest);
    for (const p of fn.params) {
      if (!needsMappedArgs && !hasAnyDefault && this.s.canPromoteToFloat64(p.name, p.strategy) && !p.isRest) {
        this.s.addLocal(p.name, "float64");
        this.s.staticNumberLocals.add(p.name);
      } else {
        this.s.addLocal(p.name, JSV);
      }
    }

    // Pre-scan for local variables
    this.s.prescanLocals(fn.body);

    // Store thisArg into a 'this' local so it can be captured by arrow closures
    if (!this.s.locals.has("this")) {
      this.s.addLocal("this", JSV);
    }
    this.s.w.emit(`ldarg.0`);
    // Non-strict this coercion: undefined/null → globalThis (ES §9.2.1.2)
    // Arrow functions inherit this — no coercion. Strict mode functions keep undefined.
    if (!fn.isArrow && !fn.isStrict) {
      this.s.w.emit(`call ${JSV} ${JSRT}::CoerceThisValue(${JSV})`);
    }
    this.s.storeLocal("this");

    // Initialize $newTarget for non-arrow functions from JSFunction.CurrentNewTarget
    // Arrow functions inherit $newTarget from enclosing scope via closure capture
    if (!fn.isArrow) {
      if (!this.s.locals.has("$newTarget")) this.s.addLocal("$newTarget", JSV);
      this.s.w.emit(`ldsfld ${JSV} ${JSFN}::CurrentNewTarget`);
      this.s.storeLocal("$newTarget");
    }

    // If this function creates closures, allocate a ClosureEnv
    if (this.s.capturedVars.size > 0) {
      const envLocal = this.s.addLocal("$env", CLOSURE_ENV);
      this.s.w.emit(`ldc.i4 ${this.s.capturedVars.size}`);
      if (this.s.readsClosure.length > 0) {
        this.s.w.emit(`call ${CLOSURE_ENV} ${CLOSURE_ENV}::get_Current()`);
      } else {
        this.s.w.emit(`ldnull`);
      }
      this.s.w.emit(`newobj instance void ${CLOSURE_ENV}::.ctor(int32, ${CLOSURE_ENV})`);
      this.s.storeLocal("$env");
    }

    // Create $paramStore array for mapped arguments (shared backing store)
    if (needsMappedArgs) {
      this.s.addLocal("$paramStore", `${JSV}[]`);
      this.s.w.emit(`ldc.i4 ${nonRestParams.length}`);
      this.s.emitNewJSValueArray();
      this.s.storeLocal("$paramStore");
    }

    // Create 'arguments' early for functions with default params so that
    // default expressions can reference the arguments object (ES §10.2.11 step 22)
    if (!fn.isArrow && hasAnyDefault) {
      if (!this.s.locals.has("arguments")) this.s.addLocal("arguments", JSV);
      this.s.w.emit(`ldarg.1`); // JSValue[] args
      if (fn.isStrict) {
        this.s.w.emit(`call ${JSV} ${JSRT}::CreateStrictArgumentsObject(${JSV}[])`);
      } else {
        this.s.w.emit(`call ${JSV} ${JSRT}::CreateArgumentsObject(${JSV}[])`);
      }
      this.s.storeLocal("arguments");
    }

    return { hasAnyDefault, needsMappedArgs };
  }

  /** Extract parameters from the args array, handling TDZ, defaults, and rest params */
  private emitParamExtraction(fn: IRFunctionDecl, hasAnyDefault: boolean, needsMappedArgs: boolean): void {
    const nonRestParams = fn.params.filter(p => !p.isRest);

    // If any parameter has a default value, initialize all params to TDZ sentinel first
    // so that default expressions referencing later params (or self) get a ReferenceError
    if (hasAnyDefault) {
      for (const p of fn.params) {
        if (!p.isRest && !this.s.staticNumberLocals.has(p.name)) {
          this.s.w.emit(`ldsfld ${JSV} ${JSV}::TDZ`);
          this.s.storeLocal(p.name);
          this.s.paramTDZVars.add(p.name);
        }
      }
    }
    for (let i = 0; i < fn.params.length; i++) {
      const p = fn.params[i];
      if (p.isRest) {
        this.s.w.emit(`ldarg.1`);
        this.s.w.emit(`ldc.i4 ${i}`);
        this.s.w.emit(`call ${JSV} ${JSRT}::CreateRestArray(${JSV}[], int32)`);
        this.s.storeLocal(p.name);
      } else {
        this.s.emitExtractParam(i, p.defaultValue ?? undefined, this.s.expressions);
        if (this.s.staticNumberLocals.has(p.name)) {
          this.s.emitUnboxDouble();
        }
        this.s.storeLocal(p.name);
      }
      // Remove from TDZ after extraction (param is now initialized)
      this.s.paramTDZVars.delete(p.name);
    }

    // Copy params to $paramStore for mapped arguments (after extraction, so defaults are resolved)
    if (needsMappedArgs) {
      for (let i = 0; i < nonRestParams.length; i++) {
        this.s.loadLocal("$paramStore");
        this.s.w.emit(`ldc.i4 ${i}`);
        this.s.loadLocal(nonRestParams[i].name);
        this.s.w.emit(`stelem ${JSV}`);
      }
    }

    // Set up mapped arguments parameter indices (non-strict, non-arrow only)
    this.s.parameterIndices = new Map();
    if (!fn.isArrow && !fn.isStrict) {
      for (let i = 0; i < fn.params.length; i++) {
        if (!fn.params[i].isRest) {
          this.s.parameterIndices.set(fn.params[i].name, i);
        }
      }
    }
  }

  /** Create the 'arguments' object (non-arrow functions, when not already created for defaults) */
  private emitArgumentsObject(fn: IRFunctionDecl, hasAnyDefault: boolean, needsMappedArgs: boolean): void {
    // Skip if already created early for default param expressions
    if (!fn.isArrow && !hasAnyDefault) {
      if (!this.s.locals.has("arguments")) this.s.addLocal("arguments", JSV);
      this.s.w.emit(`ldarg.1`); // JSValue[] args
      if (fn.isStrict) {
        // Strict mode: callee/caller throw TypeError
        this.s.w.emit(`call ${JSV} ${JSRT}::CreateStrictArgumentsObject(${JSV}[])`);
      } else if (needsMappedArgs) {
        // Mapped arguments: pass paramStore for bidirectional aliasing
        this.s.loadLocal("$paramStore");
        this.s.w.emit(`call ${JSV} ${JSRT}::CreateMappedArgumentsObject(${JSV}[], ${JSV}[])`);
      } else {
        // Sloppy mode: callee is auto-resolved from JSFunction.CurrentCallee
        this.s.w.emit(`call ${JSV} ${JSRT}::CreateArgumentsObject(${JSV}[])`);
      }
      this.s.storeLocal("arguments");
    }
  }

  /** Sync captured variables to/from the closure environment */
  private emitClosureSync(fn: IRFunctionDecl): void {
    if (this.s.capturedVars.size > 0 && this.s.locals.has("$env")) {
      // Sync 'this' to env if captured by inner arrows
      if (this.s.capturedVars.has("this")) {
        // For non-arrow functions, 'this' is arg.0 — create a local if needed
        if (!this.s.locals.has("this")) {
          this.s.addLocal("this", JSV);
          this.s.w.emit("ldarg.0");
          this.s.storeLocal("this");
        }
        this.s.syncVarToEnv("this");
      }
      // Sync 'arguments' to env if captured by inner arrows
      if (this.s.capturedVars.has("arguments") && this.s.locals.has("arguments")) {
        this.s.syncVarToEnv("arguments");
      }
      // Sync '$newTarget' to env if captured by inner arrows
      if (this.s.capturedVars.has("$newTarget") && this.s.locals.has("$newTarget")) {
        this.s.syncVarToEnv("$newTarget");
      }
      for (const p of fn.params) {
        if (this.s.capturedVars.has(p.name)) {
          this.s.syncVarToEnv(p.name);
        }
      }

      for (const name of this.s.readsClosure) {
        if (this.s.capturedVars.has(name) && !fn.params.some(p => p.name === name)) {
          const parentSlot = this.s.closureSlotMap.get(name);
          if (parentSlot !== undefined) {
            this.s.loadLocal("$env");
            this.s.w.emit(`ldc.i4 ${this.s.capturedVars.get(name)}`);
            this.s.loadLocal("$env");
            this.s.w.emit(`callvirt instance ${CLOSURE_ENV} ${CLOSURE_ENV}::get_Parent()`);
            this.s.w.emit(`ldc.i4 ${parentSlot}`);
            this.s.w.emit(`callvirt instance void ${CLOSURE_ENV}::Link(int32, ${CLOSURE_ENV}, int32)`);
          }
        }
      }
    }
  }

  /** Emit the function body: typed variant redirect or normal statement emission */
  private emitFunctionBody(fn: IRFunctionDecl): void {
    // Check if all params are typed number AND body is pure numeric -> $fast variant redirect
    const isPureNumeric = fn.params.length > 0
      && fn.params.every(p => p.strategy?.mode === "static" && p.strategy?.clrType === "float64" && !p.isRest)
      && fn.closureCaptures.length === 0
      && this.s.moduleVarNames.has(fn.name)
      && !fn.name.startsWith("$")
      && this.s.isPureNumericBody(fn.body, fn.name);

    // Check if we can redirect to a typed variant (params are native float64)
    const hasTypedNumberParams = fn.params.length > 0
      && fn.params.every(p => p.strategy?.mode === "static" && p.strategy?.clrType === "float64" && !p.isRest)
      && fn.closureCaptures.length === 0
      && !fn.body.some(s => hasNestedFunctions(s))
      && this.s.moduleVarNames.has(fn.name)
      && !fn.name.startsWith("$")
      && !fn.isAsync && !fn.isGenerator;

    if (isPureNumeric) {
      // Redirect to $fast variant (all-float64 body)
      for (const p of fn.params) {
        this.s.loadLocal(p.name);
      }
      const paramTypes = fn.params.map(() => "float64").join(", ");
      this.s.w.emit(`call float64 ${this.s.currentModuleClass}::${sanitizeName(fn.name + "$fast")}(${paramTypes})`);
      this.s.emitBoxDouble();
      this.s.w.emit(`ret`);
    } else if (hasTypedNumberParams) {
      // Redirect to $typed variant (native params, normal body)
      for (const p of fn.params) {
        this.s.loadLocal(p.name);
      }
      const paramTypes = fn.params.map(() => "float64").join(", ");
      this.s.w.emit(`call ${JSV} ${this.s.currentModuleClass}::${sanitizeName(fn.name + "$typed")}(${paramTypes})`);
      this.s.w.emit(`ret`);
    } else {
      // Cache ClosureEnv.get_Current() in a local to avoid repeated thread-static lookups
      if (this.s.readsClosure.length > 0) {
        this.s.addLocal("$env_cache", CLOSURE_ENV);
        this.s.w.emit(`call ${CLOSURE_ENV} ${CLOSURE_ENV}::get_Current()`);
        this.s.storeLocal("$env_cache");
      }

      // Reset try/return state for this function
      this.s.tryDepth = 0;
      this.s.returnLabel = null;

      // Hoist function declarations (JS semantics: function declarations are available at top of scope)
      // Deduplicate: only emit the last declaration for each name (redeclaration semantics)
      const lastFnIdx = new Map<string, number>();
      for (let i = 0; i < fn.body.length; i++) {
        if (fn.body[i].kind === "FunctionDecl") lastFnIdx.set((fn.body[i] as any).name, i);
      }
      for (let i = 0; i < fn.body.length; i++) {
        const stmt = fn.body[i];
        if (stmt.kind === "FunctionDecl") {
          if (lastFnIdx.get((stmt as any).name) !== i) continue;
          this.s.statements.emit(stmt);
        }
      }
      // Sync hoisted functions to ClosureEnv so sibling functions can access them
      if (this.s.capturedVars.size > 0 && this.s.locals.has("$env")) {
        for (const stmt of fn.body) {
          if (stmt.kind === "FunctionDecl" && this.s.capturedVars.has(stmt.name)) {
            this.s.syncVarToEnv(stmt.name);
          }
        }
      }
      for (const stmt of fn.body) {
        if (stmt.kind !== "FunctionDecl") this.s.statements.emit(stmt);
      }

      // If any return inside a try/catch used leave, emit the return label
      if (this.s.returnLabel) {
        this.s.w.emit(`${this.s.returnLabel}:`);
        this.s.loadLocal("$retval");
        this.s.w.emit(`ret`);
      }
      this.s.emitLoadUndefined();
      this.s.w.emit(`ret`);
    }
  }

  /** Restore parent state after emitting a function */
  private restoreParentState(saved: SavedParentState): void {
    this.s.disableFloat64Promotion = saved.disableFloat64;
    this.s.capturedVars = saved.capturedVars;
    this.s.readsClosure = saved.readsClosure;
    this.s.closureSlotMap = saved.closureSlotMap;
    this.s.currentFunctionName = saved.functionName;
    this.s.isCurrentFunctionStrict = saved.functionStrict;
    this.s.parameterIndices = saved.parameterIndices;
    this.s.usesMappedArguments = saved.usesMappedArgs;
    this.s.constLocals = saved.constLocals;
    this.s.paramTDZVars = saved.paramTDZVars;
  }

  /** Emit a $fast typed variant: takes float64 params, returns float64, no boxing */
  emitFastVariant(fn: IRFunctionDecl): void {
    const { bodyLines } = this.s.emitWithDeferredBody(() => {
      this.s.locals = new Map();
      this.s.localCount = 0;
      this.s.currentLocals = [];
      this.s.staticNumberLocals = new Set();
      this.s.currentFunctionName = fn.name;
      this.s.currentFastVariant = true;
      this.s.allowFloat64Promotion = true;
      this.s.capturedVars = new Map();
      this.s.readsClosure = [];
      this.s.closureSlotMap = new Map();

      for (let i = 0; i < fn.params.length; i++) {
        this.s.addLocal(fn.params[i].name, "float64");
        this.s.staticNumberLocals.add(fn.params[i].name);
      }

      this.s.prescanLocals(fn.body);

      for (let i = 0; i < fn.params.length; i++) {
        this.s.w.emit(`ldarg ${i}`);
        this.s.storeLocal(fn.params[i].name);
      }

      for (const stmt of fn.body) {
        this.s.statements.emit(stmt);
      }

      this.s.w.emit(`ldc.r8 0`);
      this.s.w.emit(`ret`);

      this.s.currentFastVariant = false;
      this.s.currentFunctionName = null;
    });

    const paramSig = fn.params.map((p, i) => `float64 '${p.name}'`).join(", ");
    const sig = `.method public hidebysig static float64\n  ${sanitizeName(fn.name + "$fast")}(${paramSig}) cil managed`;
    this.s.emitMethodWithBody(sig, bodyLines);
  }

  /**
   * Emit a $typed variant: takes native float64 params, returns JSValue.
   * Unlike $fast (which requires pure numeric body), $typed allows any body.
   */
  emitTypedVariant(fn: IRFunctionDecl): void {
    const parentLocals = this.s.locals;
    const parentLocalCount = this.s.localCount;
    const parentCurrentLocals = this.s.currentLocals;
    const parentStaticNumberLocals = this.s.staticNumberLocals;
    const parentFunctionName = this.s.currentFunctionName;
    const parentCapturedVars = this.s.capturedVars;
    const parentReadsClosure = this.s.readsClosure;
    const parentClosureSlotMap = this.s.closureSlotMap;

    const { bodyLines } = this.s.emitWithDeferredBody(() => {
      this.s.locals = new Map();
      this.s.localCount = 0;
      this.s.currentLocals = [];
      this.s.staticNumberLocals = new Set();
      this.s.currentFunctionName = fn.name;
      this.s.currentFastVariant = false; // NOT fast — normal body emission
      this.s.capturedVars = new Map();
      this.s.readsClosure = [];
      this.s.closureSlotMap = new Map();

      // Params are float64 locals (loaded from native float64 args, no JSValue unpacking)
      for (let i = 0; i < fn.params.length; i++) {
        this.s.addLocal(fn.params[i].name, "float64");
        this.s.staticNumberLocals.add(fn.params[i].name);
      }

      this.s.prescanLocals(fn.body);

      // Load native float64 args directly into locals
      for (let i = 0; i < fn.params.length; i++) {
        this.s.w.emit(`ldarg ${i}`);
        this.s.storeLocal(fn.params[i].name);
      }

      // Emit body normally — type-aware locals handle the rest
      for (const stmt of fn.body) {
        this.s.statements.emit(stmt);
      }

      this.s.emitLoadUndefined();
      this.s.w.emit(`ret`);

      this.s.currentFunctionName = parentFunctionName;
      this.s.capturedVars = parentCapturedVars;
      this.s.readsClosure = parentReadsClosure;
      this.s.closureSlotMap = parentClosureSlotMap;
    });

    // Write the method
    const paramSig = fn.params.map((p) => `float64 '${p.name}'`).join(", ");
    const sig = `.method public hidebysig static ${JSV}\n  ${sanitizeName(fn.name + "$typed")}(${paramSig}) cil managed`;
    this.s.emitMethodWithBody(sig, bodyLines);

    // Restore state
    this.s.locals = parentLocals;
    this.s.localCount = parentLocalCount;
    this.s.currentLocals = parentCurrentLocals;
    this.s.staticNumberLocals = parentStaticNumberLocals;
  }
}
