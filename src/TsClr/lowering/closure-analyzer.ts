/**
 * Closure analysis: detect captured variables and annotate IR functions.
 * Spec reference: 03-runtime-library.md §4
 *
 * Strategy: for each function scope, find variables that are:
 * 1. Referenced inside the function
 * 2. Declared in an outer scope
 *
 * These are "captures". The outer scope promotes them to a shared
 * closure environment (JSValue[] array), and inner functions receive
 * a reference to this array.
 */

import type { IRStatement, IRExpression, IRFunctionDecl, IRModule, IRParam } from "../ir/nodes";

export interface ClosureInfo {
  /** Variables captured by this function from outer scopes */
  captures: string[];
  /** Variables declared in this function that are captured by inner functions */
  promoted: string[];
}

/**
 * Analyze an IR module and annotate functions with closure capture info.
 * Mutates IRFunctionDecl.closureCaptures in place.
 */
export function analyzeClosures(mod: IRModule): void {
  // Build scope tree and analyze
  const moduleScope = new Set<string>();

  // Collect module-level declarations
  for (const stmt of mod.body) {
    collectDeclarations(stmt, moduleScope);
  }

  // Module-level function and class declarations are always accessible via static fields.
  // They should NOT be treated as closure captures — add them to global names.
  const moduleLevelDecls = new Set<string>();
  function collectModuleLevelDecls(stmts: IRStatement[]) {
    for (const stmt of stmts) {
      if (!stmt) continue;
      if (stmt.kind === "FunctionDecl") moduleLevelDecls.add(stmt.name);
      if (stmt.kind === "ClassDecl") moduleLevelDecls.add(stmt.name);
      if (stmt.kind === "VarDecl") moduleLevelDecls.add(stmt.name);
      if (stmt.kind === "Block") collectModuleLevelDecls(stmt.body);
    }
  }
  collectModuleLevelDecls(mod.body);

  // Analyze each function in the module body
  for (const stmt of mod.body) {
    if (stmt.kind === "FunctionDecl") {
      analyzeFunctionClosures(stmt, moduleScope, moduleLevelDecls);


    }
    // Also walk top-level expressions for inline functions
    walkStatementsForFunctions(mod.body, moduleScope, moduleLevelDecls);
  }
}

function analyzeFunctionClosures(fn: IRFunctionDecl, outerScope: Set<string>, moduleLevelDecls: Set<string> = new Set(), parentParams: Set<string> = new Set()): void {
  const localScope = new Set<string>();

  // The function's own name is local to itself (for recursion)
  localScope.add(fn.name);

  // 'this', 'arguments', and '$newTarget' are implicitly local to every non-arrow function
  if (!fn.isArrow) {
    localScope.add("this");
    localScope.add("arguments");
    localScope.add("$newTarget");
  }

  // Parameters are local
  for (const p of fn.params) {
    localScope.add(p.name);
  }

  // Collect declared variables in the function body
  for (const stmt of fn.body) {
    collectDeclarations(stmt, localScope);
  }

  // Find references to outer variables
  const referenced = new Set<string>();
  for (const stmt of fn.body) {
    collectReferences(stmt, referenced);
  }

  // Captures = referenced AND declared in outer scope AND not locally declared AND not global
  const captures: string[] = [];
  for (const name of referenced) {
    if (localScope.has(name) || isGlobalName(name)) continue;
    if (!outerScope.has(name)) continue;
    if (moduleLevelDecls.has(name) && !parentParams.has(name)) continue;
    captures.push(name);
  }

  // Collect sibling FunctionDecl names for cross-reference detection below
  const siblingFuncNames = new Set<string>();
  for (const stmt of fn.body) {
    if (stmt.kind === "FunctionDecl") siblingFuncNames.add(stmt.name);
  }

  fn.closureCaptures = captures;

  // Recursively analyze nested functions — pass our params AND local vars as parentLocals
  // so nested functions know which module-level names are shadowed by parent function locals
  const combinedScope = new Set([...outerScope, ...localScope]);
  const myLocals = new Set([...fn.params.map(p => p.name), ...localScope]);
  walkStatementsForFunctions(fn.body, combinedScope, moduleLevelDecls, myLocals);

  // Add sibling/self FunctionDecl references to each child FunctionDecl's closureCaptures
  if (siblingFuncNames.size > 0) {
    for (const stmt of fn.body) {
      if (stmt.kind !== "FunctionDecl") continue;
      const fnRefs = new Set<string>();
      for (const s of stmt.body) collectReferences(s, fnRefs);
      // A parameter or local of the same name shadows the sibling function.
      const ownNames = new Set(stmt.params.map(p => p.name));
      for (const s of stmt.body) collectDeclarations(s, ownNames);
      for (const name of fnRefs) {
        if (siblingFuncNames.has(name) && !ownNames.has(name) && !stmt.closureCaptures.includes(name)) {
          stmt.closureCaptures.push(name);
        }
      }
    }
  }

  // Propagate: if any nested function captures a variable from an ancestor scope
  // (not our local scope), we must also capture it to relay it
  const nestedCaptures = collectNestedCaptures(fn.body);
  for (const name of nestedCaptures) {
    if (localScope.has(name) || fn.closureCaptures.includes(name) || isGlobalName(name)) continue;
    if (!outerScope.has(name)) continue;
    if (moduleLevelDecls.has(name) && !parentParams.has(name)) continue;
    fn.closureCaptures.push(name);
  }
}

function walkStatementsForFunctions(stmts: IRStatement[], outerScope: Set<string>, mld: Set<string> = new Set(), pp: Set<string> = new Set()): void {
  for (const stmt of stmts) walkStatementForFunctions(stmt, outerScope, mld, pp);
}

function walkStatementForFunctions(stmt: IRStatement, outerScope: Set<string>, mld: Set<string> = new Set(), pp: Set<string> = new Set()): void {
  if (!stmt) return;
  switch (stmt.kind) {
    case "Block": walkStatementsForFunctions(stmt.body, outerScope, mld, pp); break;
    case "If":
      walkExpressionForFunctions(stmt.condition, outerScope, mld, pp);
      walkStatementForFunctions(stmt.then, outerScope, mld, pp);
      if (stmt.else_) walkStatementForFunctions(stmt.else_, outerScope, mld, pp); break;
    case "While": case "DoWhile":
      walkExpressionForFunctions(stmt.condition, outerScope, mld, pp);
      walkStatementForFunctions(stmt.body, outerScope, mld, pp); break;
    case "For":
      if (stmt.init) walkStatementForFunctions(stmt.init, outerScope, mld, pp);
      if (stmt.condition) walkExpressionForFunctions(stmt.condition, outerScope, mld, pp);
      if (stmt.update) walkExpressionForFunctions(stmt.update, outerScope, mld, pp);
      walkStatementForFunctions(stmt.body, outerScope, mld, pp); break;
    case "ForOf":
      walkExpressionForFunctions(stmt.iterable, outerScope, mld, pp);
      walkStatementForFunctions(stmt.body, outerScope, mld, pp); break;
    case "ExpressionStmt": walkExpressionForFunctions(stmt.expression, outerScope, mld, pp); break;
    case "VarDecl": if (stmt.init) walkExpressionForFunctions(stmt.init, outerScope, mld, pp); break;
    case "Return": if (stmt.value) walkExpressionForFunctions(stmt.value, outerScope, mld, pp); break;
    case "Throw": walkExpressionForFunctions(stmt.value, outerScope, mld, pp); break;
    case "TryCatchFinally":
      walkStatementsForFunctions(stmt.tryBlock, outerScope, mld, pp);
      if (stmt.catchBlock) walkStatementsForFunctions(stmt.catchBlock, outerScope, mld, pp);
      if (stmt.finallyBlock) walkStatementsForFunctions(stmt.finallyBlock, outerScope, mld, pp); break;
    case "FunctionDecl": analyzeFunctionClosures(stmt, outerScope, mld, pp); break;
    case "ClassDecl":
      // Analyze constructor body, method bodies, and property initializers for closures
      {
        const classScope = new Set([...outerScope, stmt.name, "this"]);
        if (stmt.constructor) {
          const ctorScope = new Set([...classScope, ...stmt.constructor.params.map(p => p.name)]);
          for (const s of stmt.constructor.body) collectDeclarations(s, ctorScope);
          walkStatementsForFunctions(stmt.constructor.body, ctorScope, mld, pp);

          // Detect constructor references to outer-scope variables (e.g., class self-name).
          // The constructor is emitted as a separate lambda, so it needs closure captures.
          const ctorRefs = new Set<string>();
          for (const s of stmt.constructor.body) collectReferences(s, ctorRefs);
          const ctorLocalNames = new Set<string>(stmt.constructor.params.map((p: any) => p.name));
          ctorLocalNames.add("this");
          for (const s of stmt.constructor.body) collectDeclarations(s, ctorLocalNames);

          for (const ref of ctorRefs) {
            if (ctorLocalNames.has(ref) || isGlobalName(ref)) continue;
            if (mld.has(ref) && !pp.has(ref)) continue;
            if (outerScope.has(ref)) {
              if (!stmt.constructor.closureCaptures.includes(ref)) {
                stmt.constructor.closureCaptures.push(ref);
              }
            }
          }
        }
        for (const method of stmt.methods) {
          const methodScope = new Set([...classScope, ...method.params.map(p => p.name)]);
          for (const s of method.body) collectDeclarations(s, methodScope);
          walkStatementsForFunctions(method.body, methodScope, mld, pp);

          // Detect method references to outer-scope variables.
          // Methods are emitted as separate functions. They can access module vars via
          // static fields, but variables from enclosing FUNCTION scopes need closure capture.
          // Only capture variables that are:
          // - Referenced in the method body
          // - NOT in the method's own params or local declarations
          // - NOT the class name or "this"
          // - NOT a global
          // - NOT a module-level declaration
          // - In the outer scope (accessible to the class)
          const methodRefs = new Set<string>();
          for (const s of method.body) collectReferences(s, methodRefs);
          // Build the set of names LOCAL to the method (params + body declarations)
          const methodLocalNames = new Set<string>(method.params.map((p: any) => p.name));
          methodLocalNames.add(stmt.name); // class name
          methodLocalNames.add("this");
          for (const s of method.body) collectDeclarations(s, methodLocalNames);

          for (const ref of methodRefs) {
            if (methodLocalNames.has(ref) || isGlobalName(ref)) continue;
            if (mld.has(ref) && !pp.has(ref)) continue;
            // This variable is from an outer scope — needs capture
            if (outerScope.has(ref)) {
              if (!(method as any)._outerCaptures) (method as any)._outerCaptures = [];
              if (!(method as any)._outerCaptures.includes(ref)) {
                (method as any)._outerCaptures.push(ref);
              }
            }
          }
        }
        // Also analyze static methods — same as instance methods
        for (const method of stmt.staticMethods ?? []) {
          const methodScope = new Set([...classScope, ...method.params.map((p: any) => p.name)]);
          for (const s of method.body) collectDeclarations(s, methodScope);
          walkStatementsForFunctions(method.body, methodScope, mld, pp);

          const methodRefs = new Set<string>();
          for (const s of method.body) collectReferences(s, methodRefs);
          const methodLocalNames = new Set<string>(method.params.map((p: any) => p.name));
          methodLocalNames.add(stmt.name);
          methodLocalNames.add("this");
          for (const s of method.body) collectDeclarations(s, methodLocalNames);

          for (const ref of methodRefs) {
            if (methodLocalNames.has(ref) || isGlobalName(ref)) continue;
            if (mld.has(ref) && !pp.has(ref)) continue;
            if (outerScope.has(ref)) {
              if (!(method as any)._outerCaptures) (method as any)._outerCaptures = [];
              if (!(method as any)._outerCaptures.includes(ref)) {
                (method as any)._outerCaptures.push(ref);
              }
            }
          }
        }
        // Property initializers (class fields) can contain arrow functions that capture 'this'
        for (const prop of stmt.properties ?? []) {
          if (prop.init) walkExpressionForFunctions(prop.init, classScope, mld, pp);
        }
        for (const prop of stmt.staticProperties ?? []) {
          if (prop.init) walkExpressionForFunctions(prop.init, classScope, mld, pp);
        }
      }
      break;
  }
}

function walkExpressionForFunctions(expr: IRExpression, outerScope: Set<string>, mld: Set<string> = new Set(), pp: Set<string> = new Set()): void {
  switch (expr.kind) {
    case "Function":
      // Treat like a FunctionDecl for analysis.
      // Use the explicit name only if it doesn't shadow an outer variable
      // (inferred names like `var app = function() {}` would shadow `app`)
      const fnExprName = (expr.name && !outerScope.has(expr.name)) ? expr.name : "<anon>";
      const fnDecl: IRFunctionDecl = {
        kind: "FunctionDecl",
        name: fnExprName,
        params: expr.params,
        body: expr.body,
        isArrow: expr.isArrow,
        isGenerator: expr.isGenerator,
        isAsync: expr.isAsync,
        closureCaptures: [],
        strategy: expr.strategy,
      };
      analyzeFunctionClosures(fnDecl, outerScope, mld, pp);
      expr.closureCaptures = fnDecl.closureCaptures;
      break;
    case "Call":
      walkExpressionForFunctions(expr.callee, outerScope, mld, pp);
      if (expr.thisArg) walkExpressionForFunctions(expr.thisArg, outerScope, mld, pp);
      for (const a of expr.args) walkExpressionForFunctions(a, outerScope, mld, pp);
      break;
    case "BinaryOp":
      walkExpressionForFunctions(expr.left, outerScope, mld, pp);
      walkExpressionForFunctions(expr.right, outerScope, mld, pp);
      break;
    case "UnaryOp":
      walkExpressionForFunctions(expr.operand, outerScope, mld, pp);
      break;
    case "Assignment":
      walkExpressionForFunctions(expr.target, outerScope, mld, pp);
      walkExpressionForFunctions(expr.value, outerScope, mld, pp);
      break;
    case "PropertyAccess":
      walkExpressionForFunctions(expr.object, outerScope, mld, pp);
      break;
    case "ElementAccess":
      walkExpressionForFunctions(expr.object, outerScope, mld, pp);
      walkExpressionForFunctions(expr.index, outerScope, mld, pp);
      break;
    case "ObjectLiteral":
      for (const p of expr.properties) walkExpressionForFunctions(p.value, outerScope, mld, pp);
      break;
    case "ArrayLiteral":
      for (const e of expr.elements) if (e) walkExpressionForFunctions(e, outerScope, mld, pp);
      break;
    case "Conditional":
      walkExpressionForFunctions(expr.condition, outerScope, mld, pp);
      walkExpressionForFunctions(expr.consequent, outerScope, mld, pp);
      walkExpressionForFunctions(expr.alternate, outerScope, mld, pp);
      break;
    case "Logical":
      walkExpressionForFunctions(expr.left, outerScope, mld, pp);
      walkExpressionForFunctions(expr.right, outerScope, mld, pp);
      break;
    case "TemplateLiteral":
      for (const e of expr.expressions) walkExpressionForFunctions(e, outerScope, mld);
      break;
    case "New":
      walkExpressionForFunctions(expr.callee, outerScope, mld);
      for (const a of expr.args) walkExpressionForFunctions(a, outerScope, mld);
      break;
  }
}

function collectDeclarations(stmt: IRStatement, scope: Set<string>): void {
  if (!stmt) return;
  switch (stmt.kind) {
    case "VarDecl":
      scope.add(stmt.name);
      break;
    case "FunctionDecl":
      scope.add(stmt.name);
      break;
    case "ClassDecl":
      scope.add(stmt.name);
      break;
    case "Block":
      for (const s of stmt.body) collectDeclarations(s, scope);
      break;
    case "If":
      collectDeclarations(stmt.then, scope);
      if (stmt.else_) collectDeclarations(stmt.else_, scope);
      break;
    case "While":
    case "DoWhile":
      collectDeclarations(stmt.body, scope);
      break;
    case "For":
      if (stmt.init) collectDeclarations(stmt.init, scope);
      collectDeclarations(stmt.body, scope);
      break;
    case "ForOf":
      scope.add(stmt.variable);
      collectDeclarations(stmt.body, scope);
      break;
    case "TryCatchFinally":
      for (const s of stmt.tryBlock) collectDeclarations(s, scope);
      if (stmt.catchParam) scope.add(stmt.catchParam);
      if (stmt.catchBlock) for (const s of stmt.catchBlock) collectDeclarations(s, scope);
      if (stmt.finallyBlock) for (const s of stmt.finallyBlock) collectDeclarations(s, scope);
      break;
  }
}

function collectReferences(stmt: IRStatement, refs: Set<string>): void {
  if (!stmt) return;
  switch (stmt.kind) {
    case "ExpressionStmt":
      collectExprRefs(stmt.expression, refs);
      break;
    case "VarDecl":
      if (stmt.init) collectExprRefs(stmt.init, refs);
      break;
    case "Return":
      if (stmt.value) collectExprRefs(stmt.value, refs);
      break;
    case "If":
      collectExprRefs(stmt.condition, refs);
      collectReferences(stmt.then, refs);
      if (stmt.else_) collectReferences(stmt.else_, refs);
      break;
    case "While":
    case "DoWhile":
      collectExprRefs(stmt.condition, refs);
      collectReferences(stmt.body, refs);
      break;
    case "For":
      if (stmt.init) collectReferences(stmt.init, refs);
      if (stmt.condition) collectExprRefs(stmt.condition, refs);
      if (stmt.update) collectExprRefs(stmt.update, refs);
      collectReferences(stmt.body, refs);
      break;
    case "ForOf":
      collectExprRefs(stmt.iterable, refs);
      collectReferences(stmt.body, refs);
      break;
    case "Block":
      for (const s of stmt.body) collectReferences(s, refs);
      break;
    case "Throw":
      collectExprRefs(stmt.value, refs);
      break;
    case "TryCatchFinally":
      for (const s of stmt.tryBlock) collectReferences(s, refs);
      if (stmt.catchBlock) for (const s of stmt.catchBlock) collectReferences(s, refs);
      if (stmt.finallyBlock) for (const s of stmt.finallyBlock) collectReferences(s, refs);
      break;
  }
}

function collectExprRefs(expr: IRExpression, refs: Set<string>): void {
  switch (expr.kind) {
    case "Identifier":
      refs.add(expr.name);
      break;
    case "BinaryOp":
      collectExprRefs(expr.left, refs);
      collectExprRefs(expr.right, refs);
      break;
    case "UnaryOp":
      collectExprRefs(expr.operand, refs);
      break;
    case "Call":
      collectExprRefs(expr.callee, refs);
      if (expr.thisArg) collectExprRefs(expr.thisArg, refs);
      for (const a of expr.args) collectExprRefs(a, refs);
      break;
    case "PropertyAccess":
      collectExprRefs(expr.object, refs);
      break;
    case "ElementAccess":
      collectExprRefs(expr.object, refs);
      collectExprRefs(expr.index, refs);
      break;
    case "Assignment":
      collectExprRefs(expr.target, refs);
      collectExprRefs(expr.value, refs);
      break;
    case "ObjectLiteral":
      for (const p of expr.properties) collectExprRefs(p.value, refs);
      break;
    case "ArrayLiteral":
      for (const e of expr.elements) if (e) collectExprRefs(e, refs);
      break;
    case "Conditional":
      collectExprRefs(expr.condition, refs);
      collectExprRefs(expr.consequent, refs);
      collectExprRefs(expr.alternate, refs);
      break;
    case "Logical":
      collectExprRefs(expr.left, refs);
      collectExprRefs(expr.right, refs);
      break;
    case "TemplateLiteral":
      for (const e of expr.expressions) collectExprRefs(e, refs);
      break;
    case "Function":
      for (const s of expr.body) collectReferences(s, refs);
      break;
    case "New":
      collectExprRefs(expr.callee, refs);
      for (const a of expr.args) collectExprRefs(a, refs);
      break;
    case "UpdateOp":
      collectExprRefs(expr.operand, refs);
      break;
    case "Spread":
      collectExprRefs(expr.argument, refs);
      break;
    case "TypeOf":
      collectExprRefs(expr.operand, refs);
      break;
    case "InstanceOf":
      collectExprRefs(expr.left, refs);
      collectExprRefs(expr.right, refs);
      break;
  }
}

const GLOBAL_NAMES = new Set([
  "console", "Math", "globalThis", "undefined", "NaN", "Infinity",
  "isNaN", "isFinite", "parseInt", "parseFloat",
  "Object", "Array", "Function", "String", "Number", "Boolean",
  "Error", "TypeError", "RangeError", "ReferenceError",
  "JSON", "Date", "Map", "Set", "Promise", "Symbol",
  "true", "false", "null",
]);

function isGlobalName(name: string): boolean {
  return GLOBAL_NAMES.has(name);
}

/** Collect all closureCaptures from nested functions (direct children only) */
function collectNestedCaptures(stmts: IRStatement[]): string[] {
  const result: string[] = [];
  for (const stmt of stmts) {
    collectNestedCapturesStmt(stmt, result);
  }
  return result;
}

function collectNestedCapturesStmt(stmt: IRStatement, result: string[]): void {
  switch (stmt.kind) {
    case "ExpressionStmt":
      collectNestedCapturesExpr(stmt.expression, result);
      break;
    case "VarDecl":
      if (stmt.init) collectNestedCapturesExpr(stmt.init, result);
      break;
    case "Return":
      if (stmt.value) collectNestedCapturesExpr(stmt.value, result);
      break;
    case "Block":
      for (const s of stmt.body) collectNestedCapturesStmt(s, result);
      break;
    case "If":
      collectNestedCapturesStmt(stmt.then, result);
      if (stmt.else_) collectNestedCapturesStmt(stmt.else_, result);
      break;
    case "While":
    case "DoWhile":
      collectNestedCapturesStmt(stmt.body, result);
      break;
    case "For":
      if (stmt.init) collectNestedCapturesStmt(stmt.init, result);
      collectNestedCapturesStmt(stmt.body, result);
      break;
    case "ForOf":
      collectNestedCapturesStmt(stmt.body, result);
      break;
    case "FunctionDecl":
      for (const cap of stmt.closureCaptures) result.push(cap);
      break;
    case "ClassDecl":
      // Propagate method outer captures (variables methods reference from beyond class scope)
      for (const method of (stmt as any).methods ?? []) {
        for (const cap of (method as any)._outerCaptures ?? []) result.push(cap);
      }
      for (const method of (stmt as any).staticMethods ?? []) {
        for (const cap of (method as any)._outerCaptures ?? []) result.push(cap);
      }
      break;
  }
}

function collectNestedCapturesExpr(expr: IRExpression, result: string[]): void {
  if (expr.kind === "Function") {
    for (const cap of expr.closureCaptures) result.push(cap);
  }
  // Recurse
  switch (expr.kind) {
    case "Call":
      collectNestedCapturesExpr(expr.callee, result);
      for (const a of expr.args) collectNestedCapturesExpr(a, result);
      break;
    case "BinaryOp":
      collectNestedCapturesExpr(expr.left, result);
      collectNestedCapturesExpr(expr.right, result);
      break;
    case "Assignment":
      collectNestedCapturesExpr(expr.value, result);
      break;
    case "ObjectLiteral":
      for (const p of expr.properties) collectNestedCapturesExpr(p.value, result);
      break;
    case "ArrayLiteral":
      for (const e of expr.elements) if (e) collectNestedCapturesExpr(e, result);
      break;
    case "Conditional":
      collectNestedCapturesExpr(expr.consequent, result);
      collectNestedCapturesExpr(expr.alternate, result);
      break;
    case "Logical":
      collectNestedCapturesExpr(expr.left, result);
      collectNestedCapturesExpr(expr.right, result);
      break;
  }
}
