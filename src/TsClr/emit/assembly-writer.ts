/**
 * Assembly scaffolding and module emission handler.
 * Extracted from emitter.ts — pure mechanical refactoring.
 */

import type { IRModule, IRStatement, IRExpression, IRExport } from "../ir/nodes";
import { DYNAMIC } from "../ir/nodes";
import { ILWriter, escapeILString, sanitizeName } from "./il-writer";
import { JSV, JSOBJ, JSSTR, JSRT, REALM, FUNC3, CLOSURE_ENV, INLINE_CACHE, BOOTSTRAPPER, TSCLR_CONFIG, MODULE_RESOLVER } from "./constants";
import { EmitState, expectedArgumentCount } from "./emit-state";
import { FunctionWriter } from "./function-writer";
import { ClassWriter } from "./class-writer";
import { findCapturedVars } from "./closure-analysis";
import { ModuleClassRegistration } from "./module-class-registration";

const NODE_BUILTINS = new Set([
  "fs", "path", "os", "http", "http2", "https", "net", "url", "crypto",
  "stream", "buffer", "events", "child_process", "worker_threads",
  "util", "assert", "querystring", "zlib", "timers", "tty",
  "readline", "dns", "cluster", "dgram", "v8", "vm", "perf_hooks",
  "fs/promises",
  "timers/promises",
  "string_decoder",
  "tls",
]);

function isNodeBuiltin(specifier: string): boolean {
  return NODE_BUILTINS.has(specifier);
}

/** Check if a specifier is an external npm package (not a relative path, not a node built-in) */
function isExternalNpmPackage(specifier: string): boolean {
  if (specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("/")) return false;
  if (isNodeBuiltin(specifier) || specifier.startsWith("node:")) return false;
  // Bare specifiers that aren't Node built-ins are npm packages
  return true;
}

export class AssemblyWriter {
  private classWriter: ClassWriter;

  constructor(private s: EmitState, private functionWriter: FunctionWriter) {
    this.classWriter = new ClassWriter(s);
  }

  emitAssemblyHeader(): void {
    this.s.w.emit(`.assembly extern System.Runtime`);
    this.s.w.emit(`{`);
    this.s.w.emit(`  .publickeytoken = (B0 3F 5F 7F 11 D5 0A 3A)`);
    this.s.w.emit(`}`);
    this.s.w.emitBlank();
    this.s.w.emit(`.assembly extern System.Console`);
    this.s.w.emit(`{`);
    this.s.w.emit(`  .publickeytoken = (B0 3F 5F 7F 11 D5 0A 3A)`);
    this.s.w.emit(`}`);
    this.s.w.emitBlank();
    this.s.w.emit(`.assembly extern TsClr.Runtime { }`);
    this.s.w.emit(`.assembly extern TsClr.Node { }`);
    this.s.w.emit(`.assembly extern TsClr.Extensions.PackageShims { }`);
    this.s.w.emitBlank();
    this.s.w.emit(`.assembly ${sanitizeName(this.s.assemblyName)}`);
    this.s.w.emit(`{`);
    this.s.w.emit(`  .ver 1:0:0:0`);
    this.s.w.emit(`}`);
    this.s.w.emitBlank();
    this.s.w.emit(`.module ${sanitizeName(this.s.assemblyName)}.dll`);
    this.s.w.emitBlank();
  }

  emitModule(mod: IRModule): void {
    const className = this.moduleClassName(mod.name);

    this.s.w.emit(`.class public abstract sealed auto ansi ${sanitizeName(className)}`);
    this.s.w.emit(`  extends [System.Runtime]System.Object`);
    this.s.w.emit(`{`);
    this.s.w.indent();
    // Mark as compiled module for runtime discovery
    this.s.w.emit(`.custom instance void [TsClr.Runtime]TsClr.Runtime.CompiledModuleAttribute::.ctor() = (01 00 00 00)`);

    // Static fields for module-level variables
    const moduleVars = this.collectModuleVars(mod.body);
    // Track let/const vars that need TDZ initialization
    const tdzVars = this.collectTDZVars(mod.body);
    this.s.moduleTDZVars = new Set(tdzVars);
    for (const stmt of mod.body) {
      if (stmt.kind === "FunctionDecl" && !moduleVars.includes(stmt.name)) {
        moduleVars.push(stmt.name);
      }
      if (stmt.kind === "ClassDecl" && !moduleVars.includes(stmt.name)) {
        moduleVars.push(stmt.name);
      }
    }
    const capturedByClosures = this.findAllCapturedVarsInModule(mod.body);
    const funcAndClassNames = new Set<string>();
    for (const stmt of mod.body) {
      if (stmt.kind === "FunctionDecl") funcAndClassNames.add(stmt.name);
      if (stmt.kind === "ClassDecl") funcAndClassNames.add(stmt.name);
    }
    const filteredModuleVars = moduleVars.filter(v =>
      !capturedByClosures.has(v) || funcAndClassNames.has(v) || v === "module" || v === "exports"
    );
    this.s.moduleVarNames = new Set(filteredModuleVars);
    this.s.functionDeclNames = funcAndClassNames;
    for (const v of filteredModuleVars) {
      this.s.w.emit(`.field public static ${JSV} ${sanitizeName(v)}`);
    }
    if (filteredModuleVars.length > 0) this.s.w.emitBlank();

    // Module initialization flag
    this.s.w.emit(`.field private static bool '$initialized'`);
    this.s.w.emitBlank();

    this.s.currentModuleClass = sanitizeName(className);

    // Build import bindings for this module
    this.s.importBindings = new Map();
    for (const imp of mod.imports) {
      // Native modules and external npm packages resolve at runtime via ModuleResolver
      const isNative = imp.source.startsWith("node:") || imp.source.startsWith("clr:")
        || isNodeBuiltin(imp.source) || isExternalNpmPackage(imp.source);
      // Resolve to actual class name using parent file context (ESM_RESOLVE)
      const resolved = this.s.resolveModuleClass(imp.source, mod.fileName);
      const sourceModClass = sanitizeName(resolved ?? this.moduleClassName(imp.source));

      for (const binding of imp.bindings) {
        this.s.importBindings.set(binding.local, {
          moduleClass: sourceModClass,
          exportName: binding.imported === "default" ? "default" : binding.imported,
          isNative,
          source: imp.source,
        });
      }
    }

    // Set module strict mode from IR (detected in lowering phase)
    this.s.isModuleStrict = mod.isStrict;

    // Emit functions declared at module level.
    // Deduplicate: when a function name appears multiple times (redeclaration),
    // only emit the last one (JS hoisting semantics — last declaration wins).
    const lastFuncDeclIndex = new Map<string, number>();
    for (let i = 0; i < mod.body.length; i++) {
      const stmt = mod.body[i];
      if (stmt.kind === "FunctionDecl") lastFuncDeclIndex.set(stmt.name, i);
    }
    for (let i = 0; i < mod.body.length; i++) {
      const stmt = mod.body[i];
      if (stmt.kind === "FunctionDecl") {
        if (lastFuncDeclIndex.get(stmt.name) !== i) continue; // skip earlier redeclarations
        this.s.functions.emitModuleFunction(stmt);
      } else if (stmt.kind === "ClassDecl") {
        this.classWriter.emitClassAsFunction(stmt);
      }
    }

    // $Initialize method (this may generate pending functions like lambdas)
    this.emitModuleInit(mod, moduleVars);

    // Emit any lambda/closure functions that were deferred
    while (this.s.pendingFunctions.length > 0) {
      const { name, decl, closureSlotMap } = this.s.pendingFunctions.shift()!;
      if (closureSlotMap) {
        this.s.pendingClosureSlotMap = closureSlotMap;
      }
      this.s.functions.emitModuleFunction({ ...decl, name });
      this.s.pendingClosureSlotMap = undefined;
    }

    // Emit deferred static fields (e.g., super class references for class expressions)
    for (const field of this.s.deferredStaticFields) {
      this.s.w.emit(field);
    }
    if (this.s.deferredStaticFields.length > 0) this.s.w.emitBlank();

    // Emit inline cache fields (one per property access site)
    for (const cacheField of this.s.inlineCacheFields) {
      this.s.w.emit(`.field private static ${INLINE_CACHE} ${cacheField}`);
    }
    if (this.s.inlineCacheFields.length > 0) this.s.w.emitBlank();

    // Emit property name constant fields
    for (const [, fieldName] of this.s.propertyNameConstants) {
      this.s.w.emit(`.field private static string ${fieldName}`);
    }
    if (this.s.propertyNameConstants.size > 0) this.s.w.emitBlank();

    // Emit source map as a static string field
    // Also record $Initialize as the module-level entry
    this.s.sourceMap.set("$Initialize", `${mod.fileName}:1`);
    const sourceMapStr = [...this.s.sourceMap.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join(";");
    this.s.w.emit(`.field public static string '$SourceMap'`);
    this.s.w.emitBlank();

    // Static constructor to initialize $SourceMap and inline caches
    this.s.w.emit(`.method private hidebysig specialname rtspecialname static void .cctor() cil managed`);
    this.s.w.emit(`{`);
    this.s.w.indent();
    this.s.w.emit(`.maxstack 1`);
    this.s.w.emit(`ldstr "${escapeILString(sourceMapStr)}"`);
    this.s.w.emit(`stsfld string ${sanitizeName(className)}::'$SourceMap'`);
    // Initialize inline caches
    for (const cacheField of this.s.inlineCacheFields) {
      this.s.w.emit(`newobj instance void ${INLINE_CACHE}::.ctor()`);
      this.s.w.emit(`stsfld ${INLINE_CACHE} ${sanitizeName(className)}::${cacheField}`);
    }
    // Initialize property name constants
    for (const [propName, fieldName] of this.s.propertyNameConstants) {
      this.s.w.emit(`ldstr "${escapeILString(propName)}"`);
      this.s.w.emit(`stsfld string ${sanitizeName(className)}::${fieldName}`);
    }
    // Initialize let/const module vars with TDZ sentinel
    for (const name of tdzVars) {
      this.s.w.emit(`ldsfld ${JSV} ${JSV}::TDZ`);
      this.s.w.emit(`stsfld ${JSV} ${sanitizeName(className)}::${sanitizeName(name)}`);
    }
    this.s.w.emit(`ret`);
    this.s.w.dedent();
    this.s.w.emit(`}`);
    this.s.w.emitBlank();

    // Export getters
    for (const exp of mod.exports) {
      this.emitExportGetter(exp, className);
    }
    this.emitNamespaceGetter(mod.exports, className);

    // Clear per-module state for next module
    this.s.sourceMap.clear();
    this.s.inlineCacheCounter = 0;
    this.s.inlineCacheFields = [];
    this.s.propertyNameConstants = new Map();
    this.s.deferredStaticFields = [];

    this.s.w.dedent();
    this.s.w.emit(`}`);
    this.s.w.emitBlank();
  }

  emitModuleInit(mod: IRModule, moduleVars: string[]): void {
    const className = this.moduleClassName(mod.name);
    this.s.currentModuleClass = sanitizeName(className);

    const parentWriter = this.s.w;
    const bodyWriter = new ILWriter();
    this.s.w = bodyWriter;

    this.s.locals = new Map();
    this.s.localCount = 0;
    this.s.currentLocals = [];
    this.s.staticNumberLocals = new Set();
    this.s.isInModuleInit = true; // Set before prescan so module vars don't get locals

    for (const stmt of mod.body) {
      if (stmt.kind !== "FunctionDecl" && stmt.kind !== "ClassDecl") {
        this.s.prescanLocals([stmt]);
      }
    }
    this.s.isInModuleInit = false; // Reset until actual init emission

    // Analyze captured vars for module-level closures
    this.s.capturedVars = new Map();
    this.s.readsClosure = [];
    this.s.closureSlotMap = new Map();
    const topLevelStmts = mod.body.filter(s => s.kind !== "FunctionDecl" && s.kind !== "ClassDecl");
    findCapturedVars(topLevelStmts, this.s.capturedVars);

    // If module-level code has captured vars, create a ClosureEnv
    if (this.s.capturedVars.size > 0) {
      this.s.addLocal("$env", CLOSURE_ENV);
      this.s.w.emit(`ldc.i4 ${this.s.capturedVars.size}`);
      this.s.w.emit(`ldnull`);
      this.s.w.emit(`newobj instance void ${CLOSURE_ENV}::.ctor(int32, ${CLOSURE_ENV})`);
      this.s.storeLocal("$env");
    }

    // Guard against double-init
    const alreadyInit = this.s.w.newLabel("ALREADY_INIT");
    this.s.w.emit(`ldsfld bool ${sanitizeName(className)}::'$initialized'`);
    this.s.w.emit(`brtrue ${alreadyInit}`);
    this.s.w.emit(`ldc.i4.1`);
    this.s.w.emit(`stsfld bool ${sanitizeName(className)}::'$initialized'`);
    this.s.w.emitBlank();

    // Register function declarations as module-level variables (before classes, for decorators)
    for (const stmt of mod.body) {
      if (stmt.kind === "FunctionDecl") {
        this.s.w.emit(`ldnull`);
        this.s.w.emit(`ldftn ${JSV} ${sanitizeName(className)}::${sanitizeName(stmt.name)}(${JSV}, ${JSV}[])`);
        this.s.w.emit(`newobj instance void ${FUNC3}::.ctor(object, native int)`);
        this.s.w.emit(`ldstr "${escapeILString(stmt.name)}"`);
        this.s.w.emit(`ldc.i4 ${expectedArgumentCount(stmt.params)}`);
        this.s.emitNewJSFunctionFromStack();
        this.s.emitWrapObject();
        this.s.w.emit(`stsfld ${JSV} ${sanitizeName(className)}::${sanitizeName(stmt.name)}`);
      }
    }

    // Emit class declarations and top-level statements in source order.
    // Classes with computed property names must be registered at the point they
    // appear so computed key expressions can reference preceding variables.
    const classReg = new ModuleClassRegistration(this.s, className);
    this.s.isInModuleInit = true;
    this.s.allowFloat64Promotion = true;
    for (const stmt of mod.body) {
      if (stmt.kind === "FunctionDecl") {
        // Already registered above
        continue;
      } else if (stmt.kind === "ClassDecl") {
        classReg.emitClassRegistration(stmt as any);
      } else {
        this.s.statements.emit(stmt);
      }
    }
    this.s.isInModuleInit = false;

    this.s.w.emit(`${alreadyInit}:`);
    this.s.w.emit(`ret`);

    // Now write the method header with all locals
    this.s.w = parentWriter;
    this.s.w.emit(`.method public hidebysig static void '$Initialize'() cil managed`);
    this.s.w.emit(`{`);
    this.s.w.indent();
    this.s.w.emit(`.maxstack ${this.s.currentMaxStack}`);
    if (this.s.currentLocals.length > 0) {
      const decls = this.s.currentLocals.map((t, i) => `${t} V_${i}`).join(", ");
      this.s.w.emit(`.locals init (${decls})`);
    }
    this.s.w.emitBlank();
    for (const line of bodyWriter.toString().split("\n")) {
      if (line.length > 0) this.s.w.emit(line);
    }
    this.s.w.dedent();
    this.s.w.emit(`}`);
    this.s.w.emitBlank();
  }

  /** `import * as ns from "./module"` reads an object holding every export */
  emitNamespaceGetter(exports: IRExport[], className: string): void {
    this.s.w.emit(`.method public hidebysig static ${JSV}`);
    this.s.w.emit(`  ${sanitizeName("$GetExport$*")}() cil managed`);
    this.s.w.emit(`{`);
    this.s.w.indent();
    this.s.w.emit(`.maxstack 4`);
    this.s.emitCreateObject();
    this.s.emitWrapObject();
    for (const name of new Set(exports.map(e => e.exported))) {
      this.s.w.emit(`dup`);
      this.s.w.emit(`ldstr "${escapeILString(name)}"`);
      this.s.w.emit(`call ${JSV} ${sanitizeName(className)}::${sanitizeName("$GetExport$" + name)}()`);
      this.s.w.emit(`call bool ${JSV}::SetProp(${JSV}, string, ${JSV})`);
      this.s.w.emit(`pop`);
    }
    this.s.w.emit(`ret`);
    this.s.w.dedent();
    this.s.w.emit(`}`);
    this.s.w.emitBlank();
  }

  emitExportGetter(exp: IRExport, className: string): void {
    this.s.w.emit(`.method public hidebysig static ${JSV}`);
    this.s.w.emit(`  ${sanitizeName("$GetExport$" + exp.exported)}() cil managed`);
    this.s.w.emit(`{`);
    this.s.w.indent();
    this.s.w.emit(`.maxstack 3`);
    if (exp.local === "$cjs_module_exports") {
      // CommonJS: read module.exports at runtime
      this.s.w.emit(`ldsfld ${JSV} ${sanitizeName(className)}::${sanitizeName("module")}`);
      this.s.w.emit(`ldstr "exports"`);
      this.s.w.emit(`call ${JSV} ${JSV}::GetProp(${JSV}, string)`);
    } else if (this.s.importBindings.has(exp.local)) {
      // Re-export of an import: resolve from the source module
      const binding = this.s.importBindings.get(exp.local)!;
      if (binding.isNative) {
        // Native/external module — resolve at runtime
        this.s.w.emit(`call class ${MODULE_RESOLVER} ${MODULE_RESOLVER}::get_Current()`);
        this.s.w.emit(`ldstr "${escapeILString(binding.source ?? exp.local)}"`);
        this.s.w.emit(`ldstr "${escapeILString(binding.exportName)}"`);
        this.s.w.emit(`ldstr ""`);
        this.s.w.emit(`callvirt instance ${JSV} ${MODULE_RESOLVER}::ResolveExport(string, string, string)`);
      } else {
        // Internal module — call $GetExport$ on source class
        this.s.w.emit(`call ${JSV} ${binding.moduleClass}::${sanitizeName("$GetExport$" + binding.exportName)}()`);
      }
    } else {
      // Direct local variable/field
      this.s.w.emit(`ldsfld ${JSV} ${sanitizeName(className)}::${sanitizeName(exp.local)}`);
    }
    this.s.w.emit(`ret`);
    this.s.w.dedent();
    this.s.w.emit(`}`);
    this.s.w.emitBlank();
  }

  emitEntryPoint(): void {

    this.s.w.emit(`.class public auto ansi beforefieldinit 'TsClr.EntryPoint'`);
    this.s.w.emit(`  extends [System.Runtime]System.Object`);
    this.s.w.emit(`{`);
    this.s.w.indent();
    this.s.w.emit(`.method public hidebysig static void Main(string[] args) cil managed`);
    this.s.w.emit(`{`);
    this.s.w.indent();
    this.s.w.emit(`.entrypoint`);
    this.s.w.emit(`.maxstack 4`);
    this.s.w.emit(`.locals init (`);
    this.s.w.emit(`  class ${BOOTSTRAPPER} bootstrapper`);
    this.s.w.emit(`)`);
    this.s.w.emitBlank();

    this.s.w.emit(`newobj instance void ${BOOTSTRAPPER}::.ctor()`);
    this.s.w.emit(`stloc.0`);
    this.s.w.emitBlank();

    this.s.w.emit(`ldloc.0`);
    this.s.w.emit(`ldarg.0`);

    this.s.w.emit(`ldnull`);
    this.s.w.emit(`ldftn void 'TsClr.EntryPoint'::'$InitializeAll'()`);
    this.s.w.emit(`newobj instance void [System.Runtime]System.Action::.ctor(object, native int)`);
    this.s.w.emitBlank();

    this.s.w.emit(`ldnull`);
    this.s.w.emitBlank();

    this.s.w.emit(`callvirt instance void ${BOOTSTRAPPER}::Main(`);
    this.s.w.emit(`  string[],`);
    this.s.w.emit(`  class [System.Runtime]System.Action,`);
    this.s.w.emit(`  class ${TSCLR_CONFIG}`);
    this.s.w.emit(`)`);
    this.s.w.emitBlank();

    this.s.w.emit(`ret`);
    this.s.w.dedent();
    this.s.w.emit(`}`);
    this.s.w.emitBlank();

    this.s.w.emit(`.method private hidebysig static void '$InitializeAll'() cil managed`);
    this.s.w.emit(`{`);
    this.s.w.indent();
    this.s.w.emit(`.maxstack 1`);
    // Topological sort: initialize dependencies before dependents
    const initOrder = this.topologicalSort(this.s.modules);
    for (const mod of initOrder) {
      const className = this.moduleClassName(mod.name);
      this.s.w.emit(`call void ${sanitizeName(className)}::'$Initialize'()`);
    }
    this.s.w.emit(`ret`);
    this.s.w.dedent();
    this.s.w.emit(`}`);

    this.s.w.dedent();
    this.s.w.emit(`}`);
    this.s.w.emitBlank();
  }

  /** Topological sort: dependencies before dependents */
  private topologicalSort(modules: IRModule[]): IRModule[] {
    const nameToMod = new Map<string, IRModule>();
    for (const m of modules) nameToMod.set(m.name, m);

    const visited = new Set<string>();
    const result: IRModule[] = [];

    const visit = (mod: IRModule) => {
      if (visited.has(mod.name)) return;
      visited.add(mod.name);
      // Visit dependencies first
      for (const imp of mod.imports) {
        const depName = this.s.resolveModuleClass(imp.source, mod.fileName);
        if (depName) {
          // Find the module with this class name
          for (const m of modules) {
            if (this.moduleClassName(m.name) === depName && !visited.has(m.name)) {
              visit(m);
            }
          }
        }
      }
      result.push(mod);
    };

    for (const mod of modules) visit(mod);
    return result;
  }

  moduleClassName(moduleName: string): string {
    // Module names are now fully qualified (e.g., "Hono.Router.RegExpRouter.Node")
    // Legacy names starting with "TsClr.Modules." pass through unchanged
    if (moduleName.includes(".")) return moduleName;
    // Fallback for bare names (backward compat)
    return `TsClr.Modules.${moduleName.replace(/[\/\\]/g, "_")}`;
  }

  collectModuleVars(body: IRStatement[]): string[] {
    const vars: string[] = [];
    const seen = new Set<string>();
    const addVar = (name: string) => { if (!seen.has(name)) { seen.add(name); vars.push(name); } };
    for (const stmt of body) {
      if (stmt.kind === "VarDecl") {
        addVar(stmt.name);
      } else if (stmt.kind === "Block") {
        // Only collect VarDecls from the immediate children of a Block
        // (these come from the VarDecl lowerer wrapping multi-declarations).
        // Do NOT recurse deeper — nested Blocks represent bare { } blocks
        // where let/const should be block-scoped.
        for (const s of stmt.body) {
          if (s.kind === "VarDecl") addVar(s.name);
        }
      }
    }
    return vars;
  }

  /** Collect let/const module-level variable names that need TDZ initialization */
  collectTDZVars(body: IRStatement[]): string[] {
    const vars: string[] = [];
    const seen = new Set<string>();
    for (const stmt of body) {
      if (stmt.kind === "VarDecl" && (stmt.declKind === "let" || stmt.declKind === "const")) {
        if (!seen.has(stmt.name)) { seen.add(stmt.name); vars.push(stmt.name); }
      } else if (stmt.kind === "Block") {
        for (const s of stmt.body) {
          if (s.kind === "VarDecl" && (s.declKind === "let" || s.declKind === "const")) {
            if (!seen.has(s.name)) { seen.add(s.name); vars.push(s.name); }
          }
        }
      }
    }
    return vars;
  }

  /** Find all variable names that are captured by any closure in the module body */
  findAllCapturedVarsInModule(body: IRStatement[]): Set<string> {
    const captured = new Set<string>();
    const walk = (stmts: IRStatement[]) => {
      for (const stmt of stmts) {
        this.walkForCaptures(stmt, captured);
      }
    };
    walk(body);
    return captured;
  }

  walkForCaptures(stmt: IRStatement, captured: Set<string>): void {
    if (!stmt) return;
    switch (stmt.kind) {
      case "ExpressionStmt":
        this.walkExprForCaptures(stmt.expression, captured);
        break;
      case "VarDecl":
        if (stmt.init) this.walkExprForCaptures(stmt.init, captured);
        break;
      case "Return":
        if (stmt.value) this.walkExprForCaptures(stmt.value, captured);
        break;
      case "Block":
        for (const s of stmt.body) this.walkForCaptures(s, captured);
        break;
      case "If":
        this.walkExprForCaptures(stmt.condition, captured);
        this.walkForCaptures(stmt.then, captured);
        if (stmt.else_) this.walkForCaptures(stmt.else_, captured);
        break;
      case "While":
      case "DoWhile":
        this.walkExprForCaptures(stmt.condition, captured);
        this.walkForCaptures(stmt.body, captured);
        break;
      case "For":
        if (stmt.init) this.walkForCaptures(stmt.init, captured);
        if (stmt.condition) this.walkExprForCaptures(stmt.condition, captured);
        if (stmt.update) this.walkExprForCaptures(stmt.update, captured);
        this.walkForCaptures(stmt.body, captured);
        break;
      case "ForOf":
        this.walkExprForCaptures(stmt.iterable, captured);
        this.walkForCaptures(stmt.body, captured);
        break;
      case "Throw":
        this.walkExprForCaptures(stmt.value, captured);
        break;
    }
  }

  walkExprForCaptures(expr: IRExpression, captured: Set<string>): void {
    if (expr.kind === "Function") {
      for (const c of expr.closureCaptures) captured.add(c);
      for (const s of expr.body) this.walkForCaptures(s as any, captured);
    }
    switch (expr.kind) {
      case "BinaryOp":
        this.walkExprForCaptures(expr.left, captured);
        this.walkExprForCaptures(expr.right, captured);
        break;
      case "Call":
        this.walkExprForCaptures(expr.callee, captured);
        if (expr.thisArg) this.walkExprForCaptures(expr.thisArg, captured);
        for (const a of expr.args) this.walkExprForCaptures(a, captured);
        break;
      case "Assignment":
        this.walkExprForCaptures(expr.value, captured);
        break;
      case "ObjectLiteral":
        for (const p of expr.properties) this.walkExprForCaptures(p.value, captured);
        break;
      case "ArrayLiteral":
        for (const e of expr.elements) if (e) this.walkExprForCaptures(e, captured);
        break;
      case "PropertyAccess":
        this.walkExprForCaptures(expr.object, captured);
        break;
      case "ElementAccess":
        this.walkExprForCaptures(expr.object, captured);
        this.walkExprForCaptures(expr.index, captured);
        break;
      case "Logical":
        this.walkExprForCaptures(expr.left, captured);
        this.walkExprForCaptures(expr.right, captured);
        break;
      case "Conditional":
        this.walkExprForCaptures(expr.condition, captured);
        this.walkExprForCaptures(expr.consequent, captured);
        this.walkExprForCaptures(expr.alternate, captured);
        break;
      case "New":
        this.walkExprForCaptures(expr.callee, captured);
        for (const a of expr.args) this.walkExprForCaptures(a, captured);
        break;
      case "UnaryOp":
        this.walkExprForCaptures(expr.operand, captured);
        break;
      case "UpdateOp":
        this.walkExprForCaptures(expr.operand, captured);
        break;
    }
  }
}
