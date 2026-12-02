import * as ts from "typescript";
import type { IRExpression, IRObjectProperty, IRParam, IRStatement } from "../../ir/nodes";
import type { ExpressionLowerer, LoweringContext } from "../lowerer";
import { DYNAMIC, hasStrictDirective } from "../lowerer";
import { wrapFunctionBody } from "../async-helpers";

// --- Helpers for rewriting `super` in object literal methods ---

/** Check if an IR expression tree contains a reference to `super` */
function exprContainsSuper(expr: IRExpression): boolean {
  if (expr.kind === "Identifier" && expr.name === "super") return true;
  switch (expr.kind) {
    case "Call": return exprContainsSuper(expr.callee) || expr.args.some(exprContainsSuper) || (expr.thisArg ? exprContainsSuper(expr.thisArg) : false);
    case "PropertyAccess": return exprContainsSuper(expr.object);
    case "ElementAccess": return exprContainsSuper(expr.object) || exprContainsSuper(expr.index);
    case "BinaryOp": return exprContainsSuper(expr.left) || exprContainsSuper(expr.right);
    case "UnaryOp": return exprContainsSuper(expr.operand);
    case "Assignment": return exprContainsSuper(expr.target) || exprContainsSuper(expr.value);
    case "Conditional": return exprContainsSuper(expr.condition) || exprContainsSuper(expr.consequent) || exprContainsSuper(expr.alternate);
    case "Logical": return exprContainsSuper(expr.left) || exprContainsSuper(expr.right);
    case "ObjectLiteral": return expr.properties.some(p => exprContainsSuper(p.value));
    case "ArrayLiteral": return expr.elements.some(e => e ? exprContainsSuper(e) : false);
    case "Spread": return exprContainsSuper(expr.argument);
    case "Function":
      // Arrow functions inherit super lexically; non-arrow functions do not
      if (expr.isArrow) return bodyContainsSuper(expr.body);
      return false;
    default: return false;
  }
}

function stmtContainsSuper(stmt: IRStatement): boolean {
  switch (stmt.kind) {
    case "ExpressionStmt": return exprContainsSuper(stmt.expression);
    case "VarDecl": return stmt.init ? exprContainsSuper(stmt.init) : false;
    case "Return": return stmt.value ? exprContainsSuper(stmt.value) : false;
    case "If": return exprContainsSuper(stmt.condition) || stmtContainsSuper(stmt.then) || (stmt.else_ ? stmtContainsSuper(stmt.else_) : false);
    case "Block": return bodyContainsSuper(stmt.body);
    case "While": case "DoWhile": return exprContainsSuper(stmt.condition) || stmtContainsSuper(stmt.body);
    case "For": return (stmt.init ? stmtContainsSuper(stmt.init) : false) || (stmt.condition ? exprContainsSuper(stmt.condition) : false) || (stmt.update ? exprContainsSuper(stmt.update) : false) || stmtContainsSuper(stmt.body);
    case "ForOf": return exprContainsSuper(stmt.iterable) || stmtContainsSuper(stmt.body);
    case "Throw": return exprContainsSuper(stmt.value);
    default: return false;
  }
}

function bodyContainsSuper(body: IRStatement[]): boolean {
  return body.some(stmtContainsSuper);
}

/** Build IR for `Object.getPrototypeOf(homeVarName)` */
function makeGetPrototypeOfHome(homeVarName: string): IRExpression {
  return {
    kind: "Call", strategy: DYNAMIC,
    callee: {
      kind: "PropertyAccess", property: "getPrototypeOf", strategy: DYNAMIC,
      object: { kind: "Identifier", name: "Object", binding: "global", strategy: DYNAMIC },
    },
    thisArg: null,
    args: [{ kind: "Identifier", name: homeVarName, binding: "local", strategy: DYNAMIC }],
  };
}

/** Rewrite `super.x(args)` and `super.x` within expressions for object literal methods */
function rewriteObjSuperInExpr(expr: IRExpression, homeVar: string): IRExpression {
  // super.method(args) -> Object.getPrototypeOf($home).method.call(this, ...args)
  if (expr.kind === "Call" && expr.callee.kind === "PropertyAccess"
      && expr.callee.object.kind === "Identifier" && expr.callee.object.name === "super") {
    return {
      kind: "Call", strategy: DYNAMIC,
      callee: {
        kind: "PropertyAccess", property: "call", strategy: DYNAMIC,
        object: {
          kind: "PropertyAccess", property: expr.callee.property, strategy: DYNAMIC,
          object: makeGetPrototypeOfHome(homeVar),
        },
      },
      thisArg: null,
      args: [
        { kind: "Identifier", name: "this", binding: "local", strategy: DYNAMIC },
        ...expr.args.map(a => rewriteObjSuperInExpr(a, homeVar)),
      ],
    };
  }

  // super.prop (non-call) -> Object.getPrototypeOf($home).prop
  if (expr.kind === "PropertyAccess" && expr.object.kind === "Identifier" && expr.object.name === "super") {
    return {
      kind: "PropertyAccess", property: expr.property, strategy: DYNAMIC,
      object: makeGetPrototypeOfHome(homeVar),
    };
  }

  // Recurse into subexpressions
  switch (expr.kind) {
    case "Call":
      return { ...expr, callee: rewriteObjSuperInExpr(expr.callee, homeVar), args: expr.args.map(a => rewriteObjSuperInExpr(a, homeVar)), thisArg: expr.thisArg ? rewriteObjSuperInExpr(expr.thisArg, homeVar) : null };
    case "BinaryOp":
      return { ...expr, left: rewriteObjSuperInExpr(expr.left, homeVar), right: rewriteObjSuperInExpr(expr.right, homeVar) };
    case "UnaryOp":
      return { ...expr, operand: rewriteObjSuperInExpr(expr.operand, homeVar) };
    case "Assignment":
      return { ...expr, target: rewriteObjSuperInExpr(expr.target, homeVar), value: rewriteObjSuperInExpr(expr.value, homeVar) };
    case "PropertyAccess":
      return { ...expr, object: rewriteObjSuperInExpr(expr.object, homeVar) };
    case "ElementAccess":
      return { ...expr, object: rewriteObjSuperInExpr(expr.object, homeVar), index: rewriteObjSuperInExpr(expr.index, homeVar) };
    case "Conditional":
      return { ...expr, condition: rewriteObjSuperInExpr(expr.condition, homeVar), consequent: rewriteObjSuperInExpr(expr.consequent, homeVar), alternate: rewriteObjSuperInExpr(expr.alternate, homeVar) };
    case "Logical":
      return { ...expr, left: rewriteObjSuperInExpr(expr.left, homeVar), right: rewriteObjSuperInExpr(expr.right, homeVar) };
    case "Spread":
      return { ...expr, argument: rewriteObjSuperInExpr(expr.argument, homeVar) };
    case "Function":
      // Arrow functions inherit super lexically
      if (expr.isArrow) {
        return { ...expr, body: rewriteObjSuperInBody(expr.body, homeVar) };
      }
      return expr;
    default:
      return expr;
  }
}

function rewriteObjSuperInStmt(stmt: IRStatement, homeVar: string): IRStatement {
  switch (stmt.kind) {
    case "ExpressionStmt":
      return { ...stmt, expression: rewriteObjSuperInExpr(stmt.expression, homeVar) };
    case "VarDecl":
      return stmt.init ? { ...stmt, init: rewriteObjSuperInExpr(stmt.init, homeVar) } : stmt;
    case "Return":
      return stmt.value ? { ...stmt, value: rewriteObjSuperInExpr(stmt.value, homeVar) } : stmt;
    case "If":
      return { ...stmt, condition: rewriteObjSuperInExpr(stmt.condition, homeVar), then: rewriteObjSuperInStmt(stmt.then, homeVar), else_: stmt.else_ ? rewriteObjSuperInStmt(stmt.else_, homeVar) : null };
    case "Block":
      return { ...stmt, body: rewriteObjSuperInBody(stmt.body, homeVar) };
    case "While": case "DoWhile":
      return { ...stmt, condition: rewriteObjSuperInExpr(stmt.condition, homeVar), body: rewriteObjSuperInStmt(stmt.body, homeVar) };
    case "For":
      return { ...stmt, init: stmt.init ? rewriteObjSuperInStmt(stmt.init, homeVar) : null, condition: stmt.condition ? rewriteObjSuperInExpr(stmt.condition, homeVar) : null, update: stmt.update ? rewriteObjSuperInExpr(stmt.update, homeVar) : null, body: rewriteObjSuperInStmt(stmt.body, homeVar) };
    case "ForOf":
      return { ...stmt, iterable: rewriteObjSuperInExpr(stmt.iterable, homeVar), body: rewriteObjSuperInStmt(stmt.body, homeVar) };
    case "Throw":
      return { ...stmt, value: rewriteObjSuperInExpr(stmt.value, homeVar) };
    default:
      return stmt;
  }
}

function rewriteObjSuperInBody(body: IRStatement[], homeVar: string): IRStatement[] {
  return body.map(s => rewriteObjSuperInStmt(s, homeVar));
}

let objSuperCounter = 0;

/**
 * If any method/getter/setter in the object literal uses `super`, wrap the
 * entire expression in an IIFE that captures the object in a local so that
 * `super.x` can be rewritten to `Object.getPrototypeOf($home).x`.
 */
function maybeWrapObjectSuperIIFE(objLiteral: IRExpression & { kind: "ObjectLiteral" }): IRExpression {
  // Check if any method or accessor body contains super
  const hasSuper = objLiteral.properties.some(p => {
    if (p.value.kind === "Function" && !p.value.isArrow) {
      return bodyContainsSuper(p.value.body);
    }
    return false;
  });
  if (!hasSuper) return objLiteral;

  const homeVar = `$objSuper_${objSuperCounter++}`;

  // Rewrite super references in all method/accessor bodies
  const rewrittenProps = objLiteral.properties.map(p => {
    if (p.value.kind === "Function" && !p.value.isArrow && bodyContainsSuper(p.value.body)) {
      return { ...p, value: { ...p.value, body: rewriteObjSuperInBody(p.value.body, homeVar) } };
    }
    return p;
  });

  const rewrittenObj: IRExpression = { ...objLiteral, properties: rewrittenProps };

  // Wrap in IIFE: (function() { var $home = {...}; return $home; })()
  return {
    kind: "Call", strategy: DYNAMIC,
    callee: {
      kind: "Function", name: null,
      params: [], body: [
        { kind: "VarDecl", name: homeVar, declKind: "var" as const, init: rewrittenObj, strategy: DYNAMIC },
        { kind: "Return", value: { kind: "Identifier", name: homeVar, binding: "local", strategy: DYNAMIC } },
      ],
      isArrow: false, isGenerator: false, isAsync: false,
      closureCaptures: [], strategy: DYNAMIC,
    },
    thisArg: null,
    args: [],
  };
}

export const objectLiteralLowerer: ExpressionLowerer = {
  isMatch: (node) => ts.isObjectLiteralExpression(node),
  lower: (node, ctx) => {
    const n = node as ts.ObjectLiteralExpression;
    const properties: IRObjectProperty[] = [];

    for (const prop of n.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const key = ts.isComputedPropertyName(prop.name)
          ? ctx.lowerExpression(prop.name.expression)
          : ts.isStringLiteral(prop.name) ? prop.name.text : prop.name.getText();
        properties.push({ key, value: ctx.lowerExpression(prop.initializer), isComputed: ts.isComputedPropertyName(prop.name), isSpread: false });
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        properties.push({ key: prop.name.text, value: { kind: "Identifier", name: prop.name.text, binding: "local", strategy: DYNAMIC }, isComputed: false, isSpread: false });
      } else if (ts.isMethodDeclaration(prop)) {
        const isComputed = ts.isComputedPropertyName(prop.name);
        const name = prop.name.getText();
        const key: string | IRExpression = isComputed
          ? ctx.lowerExpression((prop.name as ts.ComputedPropertyName).expression) : name;
        let body = prop.body ? ctx.lowerStatements(prop.body.statements) : [];
        const methodIsGenerator = !!prop.asteriskToken;
        const methodIsAsync = !!prop.modifiers?.some((m: ts.ModifierLike) => m.kind === ts.SyntaxKind.AsyncKeyword);
        body = wrapFunctionBody(body, prop.parameters, ctx, {
          isAsync: methodIsAsync, isGenerator: methodIsGenerator, addImplicitAsyncReturn: false,
        });
        properties.push({
          key,
          value: {
            kind: "Function", name: isComputed ? "<computed>" : name,
            params: ctx.lowerParams(prop.parameters), body,
            isArrow: false, isGenerator: methodIsGenerator,
            isAsync: methodIsAsync,
            closureCaptures: [], strategy: DYNAMIC,
          },
          isComputed, isSpread: false,
        });
      } else if (ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
        const isGetter = ts.isGetAccessorDeclaration(prop);
        const isCompAcc = ts.isComputedPropertyName(prop.name);
        const name = isCompAcc
          ? ((prop.name as ts.ComputedPropertyName).expression.getText() || "<computed>")
          : (ts.isStringLiteral(prop.name) ? prop.name.text : prop.name.getText());
        const prefix = isGetter ? "$getter$" : "$setter$";
        const body = prop.body ? ctx.lowerStatements(prop.body.statements) : [];
        const computedKeyExpr = isCompAcc
          ? ctx.lowerExpression((prop.name as ts.ComputedPropertyName).expression)
          : null;
        properties.push({
          key: prefix + name,
          value: {
            kind: "Function", name: (isGetter ? "get " : "set ") + name,
            params: isGetter ? [] : ctx.lowerParams(prop.parameters), body,
            isArrow: false, isGenerator: false, isAsync: false,
            closureCaptures: [], strategy: DYNAMIC,
          },
          isComputed: isCompAcc, isSpread: false,
          computedKey: computedKeyExpr,
        });
      } else if (ts.isSpreadAssignment(prop)) {
        properties.push({ key: "", value: ctx.lowerExpression(prop.expression), isComputed: false, isSpread: true });
      }
    }
    const objLiteral = { kind: "ObjectLiteral" as const, properties, strategy: DYNAMIC };
    return maybeWrapObjectSuperIIFE(objLiteral);
  },
};

export const arrayLiteralLowerer: ExpressionLowerer = {
  isMatch: (node) => ts.isArrayLiteralExpression(node),
  lower: (node, ctx) => {
    const n = node as ts.ArrayLiteralExpression;
    const elements = n.elements.map(el => ts.isOmittedExpression(el) ? null : ctx.lowerExpression(el));
    return { kind: "ArrayLiteral", elements, strategy: DYNAMIC };
  },
};

/** True if the function's parameters or body mention `name`. */
function mentionsName(fn: ts.FunctionExpression, name: string): boolean {
  const visit = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) && node.text === name) || !!ts.forEachChild(node, visit);
  return fn.parameters.some(visit) || visit(fn.body);
}

/**
 * A named function expression can refer to itself by name, but that name is not
 * visible outside it. Bind it in a private scope:
 *   (() => { var name = function name() {...}; return name; })()
 */
function bindOwnName(name: string, fn: IRExpression): IRExpression {
  const wrapper: IRExpression = {
    kind: "Function", name: null, params: [],
    body: [
      { kind: "VarDecl", name, declKind: "var", init: fn, strategy: DYNAMIC },
      { kind: "Return", value: { kind: "Identifier", name, binding: "local", strategy: DYNAMIC } },
    ],
    isArrow: true, isGenerator: false, isAsync: false, closureCaptures: [], strategy: DYNAMIC,
  };
  return { kind: "Call", callee: wrapper, thisArg: null, args: [], strategy: DYNAMIC };
}

export const functionExpressionLowerer: ExpressionLowerer = {
  isMatch: (node) => ts.isFunctionExpression(node) || ts.isArrowFunction(node),
  lower: (node, ctx) => {
    const n = node as ts.FunctionExpression | ts.ArrowFunction;
    const isAsync = !!n.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword);
    const isGenerator = !!n.asteriskToken;

    // Detect strict mode BEFORE lowering body so inner functions inherit it
    const hasOwnStrict = ts.isBlock(n.body) ? hasStrictDirective(n.body.statements) : false;
    const isStrict = ctx.isStrictContext || hasOwnStrict;

    // Temporarily set strict/generator context for body lowering
    const prevStrict = ctx.isStrictContext;
    const prevGenerator = ctx.isGeneratorContext;
    if (isStrict && !ts.isArrowFunction(n)) ctx.isStrictContext = true;
    // Generator context: set for generators, reset for non-generators (IIFEs etc.)
    // Arrow functions inherit generator context from enclosing scope
    if (!ts.isArrowFunction(n)) ctx.isGeneratorContext = isGenerator;

    let body: IRStatement[] = [];
    if (ts.isBlock(n.body)) {
      body.push(...ctx.lowerStatements(n.body.statements));
    } else {
      body.push({ kind: "Return", value: ctx.lowerExpression(n.body) });
    }
    ctx.isStrictContext = prevStrict;
    ctx.isGeneratorContext = prevGenerator;

    body = wrapFunctionBody(body, n.parameters, ctx, { isAsync, isGenerator });

    const fn: IRExpression = {
      kind: "Function",
      name: ts.isFunctionExpression(n) ? (n.name?.text ?? null) : null,
      params: ctx.lowerParams(n.parameters),
      body,
      isArrow: ts.isArrowFunction(n),
      isGenerator,
      isAsync,
      isStrict,
      closureCaptures: [], strategy: DYNAMIC,
    };
    if (ts.isFunctionExpression(n) && n.name && mentionsName(n, n.name.text)) {
      return bindOwnName(n.name.text, fn);
    }
    return fn;
  },
};
