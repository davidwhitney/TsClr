import * as ts from "typescript";
import type { IRExpression } from "../../ir/nodes";
import type { ExpressionLowerer, LoweringContext } from "../lowerer";
import { DYNAMIC } from "../lowerer";

/** Mangle private field names: #foo → __priv_foo */
export function manglePropertyName(name: ts.MemberName): string {
  if (ts.isPrivateIdentifier(name)) {
    return "__priv_" + name.text.slice(1); // strip # prefix
  }
  return name.text;
}

export const propertyAccessLowerer: ExpressionLowerer = {
  isMatch: (node) => ts.isPropertyAccessExpression(node),
  lower: (node, ctx) => {
    const n = node as ts.PropertyAccessExpression;
    const obj = ctx.lowerExpression(n.expression);
    const prop = manglePropertyName(n.name);
    if (n.questionDotToken) {
      // a?.b → a == null ? undefined : a.b
      return {
        kind: "Conditional", strategy: DYNAMIC,
        condition: { kind: "BinaryOp", op: "==", strategy: DYNAMIC, left: obj, right: { kind: "Literal", value: null, strategy: DYNAMIC } },
        consequent: { kind: "Literal", value: undefined, strategy: DYNAMIC },
        alternate: { kind: "PropertyAccess", object: obj, property: prop, strategy: DYNAMIC },
      };
    }
    return { kind: "PropertyAccess", object: obj, property: prop, strategy: DYNAMIC };
  },
};

export const elementAccessLowerer: ExpressionLowerer = {
  isMatch: (node) => ts.isElementAccessExpression(node),
  lower: (node, ctx) => {
    const n = node as ts.ElementAccessExpression;
    const obj = ctx.lowerExpression(n.expression);
    const index = ctx.lowerExpression(n.argumentExpression);
    if (n.questionDotToken) {
      // a?.[b] → a == null ? undefined : a[b]
      return {
        kind: "Conditional", strategy: DYNAMIC,
        condition: { kind: "BinaryOp", op: "==", strategy: DYNAMIC, left: obj, right: { kind: "Literal", value: null, strategy: DYNAMIC } },
        consequent: { kind: "Literal", value: undefined, strategy: DYNAMIC },
        alternate: { kind: "ElementAccess", object: obj, index, strategy: DYNAMIC },
      };
    }
    return { kind: "ElementAccess", object: obj, index, strategy: DYNAMIC };
  },
};

export const callExpressionLowerer: ExpressionLowerer = {
  isMatch: (node) => ts.isCallExpression(node),
  lower: (node, ctx) => {
    const n = node as ts.CallExpression;

    // Check if the callee is an optional property access (e.g. nothing?.toString())
    // or the call itself is optional (e.g. obj.fn?.())
    const calleeIsOptionalAccess = ts.isPropertyAccessExpression(n.expression) && n.expression.questionDotToken;
    const callIsOptional = !!(n as any).questionDotToken;

    if (calleeIsOptionalAccess) {
      // nothing?.toString() — the entire call should short-circuit
      const propAccess = n.expression as ts.PropertyAccessExpression;
      const obj = ctx.lowerExpression(propAccess.expression);
      const fullCallee: IRExpression = { kind: "PropertyAccess", object: obj, property: propAccess.name.text, strategy: DYNAMIC };
      const callExpr: IRExpression = {
        kind: "Call", callee: fullCallee, thisArg: obj,
        args: n.arguments.map(a => ctx.lowerExpression(a)), strategy: DYNAMIC,
      };
      return {
        kind: "Conditional", strategy: DYNAMIC,
        condition: { kind: "BinaryOp", op: "==", strategy: DYNAMIC, left: obj, right: { kind: "Literal", value: null, strategy: DYNAMIC } },
        consequent: { kind: "Literal", value: undefined, strategy: DYNAMIC },
        alternate: callExpr,
      };
    }

    let callee = ctx.lowerExpression(n.expression);
    let thisArg: IRExpression | null = null;
    if (callee.kind === "PropertyAccess") thisArg = callee.object;
    if (callee.kind === "ElementAccess") {
      // obj[key](args) keeps obj as the receiver; super[key](args) keeps the current this
      thisArg = callee.object.kind === "Identifier" && callee.object.name === "super"
        ? { kind: "Identifier", name: "this", binding: "local", strategy: DYNAMIC }
        : callee.object;
    }

    const callExpr: IRExpression = { kind: "Call", callee, thisArg, args: n.arguments.map(a => ctx.lowerExpression(a)), strategy: DYNAMIC };

    // obj.fn?.() — optional call: if callee is nullish, return undefined
    if (callIsOptional) {
      return {
        kind: "Conditional", strategy: DYNAMIC,
        condition: { kind: "BinaryOp", op: "==", strategy: DYNAMIC, left: callee, right: { kind: "Literal", value: null, strategy: DYNAMIC } },
        consequent: { kind: "Literal", value: undefined, strategy: DYNAMIC },
        alternate: callExpr,
      };
    }

    return callExpr;
  },
};

export const newExpressionLowerer: ExpressionLowerer = {
  isMatch: (node) => ts.isNewExpression(node),
  lower: (node, ctx) => {
    const n = node as ts.NewExpression;
    return { kind: "New", callee: ctx.lowerExpression(n.expression), args: n.arguments?.map(a => ctx.lowerExpression(a)) ?? [], strategy: DYNAMIC };
  },
};
