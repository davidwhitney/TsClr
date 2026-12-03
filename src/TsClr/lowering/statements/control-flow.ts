/**
 * Control flow statement lowering: if, while, do-while, for, for-of, for-in, switch.
 * Also handles expression statements (including destructuring assignment),
 * block statements, return, throw, break, continue, labeled statements.
 *
 * Try/catch is in ./try-catch.ts
 * Block-scope utilities are in ./block-scope-utils.ts
 */

import * as ts from "typescript";
import type { IRStatement, IRExpression } from "../../ir/nodes";
import type { StatementLowerer, LoweringContext } from "../lowerer";
import { DYNAMIC } from "../lowerer";
import { lowerObjectDestructuringFromIdent, lowerArrayDestructuringFromIdent } from "../expressions/destructuring";
import { markBlockScoped, renameRefsInStmt, renameRefsInExpr } from "./block-scope-utils";

// Re-export try-catch lowerer so existing imports from control-flow still work
export { tryStatementLowerer } from "./try-catch";

export const ifStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isIfStatement(node),
  lower: (node, ctx) => {
    const s = node as ts.IfStatement;
    return {
      kind: "If",
      condition: ctx.lowerExpression(s.expression),
      then: ctx.lowerStatement(s.thenStatement)!,
      else_: s.elseStatement ? ctx.lowerStatement(s.elseStatement) : null,
    };
  },
};

export const whileStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isWhileStatement(node),
  lower: (node, ctx) => {
    const s = node as ts.WhileStatement;
    return { kind: "While", condition: ctx.lowerExpression(s.expression), body: ctx.lowerStatement(s.statement)! };
  },
};

export const doWhileStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isDoStatement(node),
  lower: (node, ctx) => {
    const s = node as ts.DoStatement;
    return { kind: "DoWhile", condition: ctx.lowerExpression(s.expression), body: ctx.lowerStatement(s.statement)! };
  },
};

export const forStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isForStatement(node),
  lower: (node, ctx) => {
    const s = node as ts.ForStatement;
    let init: IRStatement | null = null;
    if (s.initializer) {
      if (ts.isVariableDeclarationList(s.initializer)) {
        const fake = ts.factory.createVariableStatement(undefined, s.initializer);
        init = ctx.lowerStatement(fake as ts.VariableStatement);
      } else {
        init = { kind: "ExpressionStmt", expression: ctx.lowerExpression(s.initializer) };
      }
    }
    const forStmt: IRStatement = {
      kind: "For", init,
      condition: s.condition ? ctx.lowerExpression(s.condition) : null,
      update: s.incrementor ? ctx.lowerExpression(s.incrementor) : null,
      body: ctx.lowerStatement(s.statement)!,
    };

    // Rename let/const for-loop variables to avoid leaking to outer scope
    if (s.initializer && ts.isVariableDeclarationList(s.initializer)
        && (s.initializer.flags & ts.NodeFlags.Let || s.initializer.flags & ts.NodeFlags.Const)) {
      const renames = new Map<string, string>();
      for (const decl of s.initializer.declarations) {
        if (ts.isIdentifier(decl.name)) {
          renames.set(decl.name.text, ctx.tmpName("for_" + decl.name.text));
        }
      }
      if (renames.size > 0) {
        // Rename in init VarDecl
        if (init && init.kind === "VarDecl" && renames.has(init.name)) {
          (init as any).name = renames.get(init.name)!;
        } else if (init && init.kind === "Block") {
          for (const s of init.body) {
            if (s && s.kind === "VarDecl" && renames.has(s.name)) {
              (s as any).name = renames.get(s.name)!;
            }
          }
        }
        // Rename in condition, update, body
        if ((forStmt as any).condition) renameRefsInExpr((forStmt as any).condition, renames);
        if ((forStmt as any).update) renameRefsInExpr((forStmt as any).update, renames);
        renameRefsInStmt((forStmt as any).body, renames);
        // Also rename in init expressions (the VarDecl init)
        if (init && init.kind === "VarDecl" && init.init) renameRefsInExpr(init.init, renames);
        if (init && init.kind === "Block") {
          for (const s of init.body) {
            if (s && s.kind === "VarDecl" && s.init) renameRefsInExpr(s.init, renames);
          }
        }
      }
    }

    return forStmt;
  },
};

export const forOfStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isForOfStatement(node),
  lower: (node, ctx) => {
    const s = node as ts.ForOfStatement;

    if (ts.isVariableDeclarationList(s.initializer)) {
      const decl = s.initializer.declarations[0];
      const declKind = s.initializer.flags & ts.NodeFlags.Let ? "let"
        : s.initializer.flags & ts.NodeFlags.Const ? "const" : "var";

      // Handle destructuring patterns in for-of: for (const [a, b] of ...) or for (const {a, b} of ...)
      if (ts.isArrayBindingPattern(decl.name) || ts.isObjectBindingPattern(decl.name)) {
        const tmpVar = ctx.tmpName("forof_item");
        const body = ctx.lowerStatement(s.statement)!;

        // Build destructuring statements from the temp variable
        const destructStmts: IRStatement[] = [];
        if (ts.isArrayBindingPattern(decl.name)) {
          lowerArrayDestructuringFromIdent(decl.name, tmpVar, declKind, destructStmts, ctx);
        } else {
          lowerObjectDestructuringFromIdent(decl.name, tmpVar, declKind, destructStmts, ctx);
        }

        // Wrap: { destructure from tmpVar; original body }
        const wrappedBody: IRStatement = {
          kind: "Block",
          body: [...destructStmts, body],
        };

        return {
          kind: "ForOf", variable: tmpVar,
          iterable: ctx.lowerExpression(s.expression),
          body: wrappedBody,
          isAwait: !!s.awaitModifier,
        };
      }

      // Simple identifier case
      if (ts.isIdentifier(decl.name)) {
        return {
          kind: "ForOf", variable: decl.name.text,
          iterable: ctx.lowerExpression(s.expression),
          body: ctx.lowerStatement(s.statement)!,
          isAwait: !!s.awaitModifier,
        };
      }
    }

    return {
      kind: "ForOf", variable: "<forof>",
      iterable: ctx.lowerExpression(s.expression),
      body: ctx.lowerStatement(s.statement)!,
    };
  },
};

export const switchStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isSwitchStatement(node),
  lower: (node, ctx) => {
    const s = node as ts.SwitchStatement;
    const discriminant = ctx.lowerExpression(s.expression);
    const tmpName = ctx.tmpName("switch");
    const stmts: IRStatement[] = [];

    stmts.push({ kind: "VarDecl", name: tmpName, declKind: "const", init: discriminant, strategy: DYNAMIC });

    // Build raw case list preserving fall-through info
    const rawCases: { test: IRExpression | null; body: IRStatement[]; hasBreak: boolean }[] = [];

    for (const clause of s.caseBlock.clauses) {
      const allStmts = ctx.lowerStatements(clause.statements)
        .filter((s): s is IRStatement => s !== null);
      // Only a plain `break` ends the clause; `break label` must still be emitted
      const isOwnBreak = (s: IRStatement) => s.kind === "Break" && !s.label;
      const hasBreak = allStmts.some(isOwnBreak);
      const body = allStmts.filter(s => !isOwnBreak(s));
      rawCases.push({
        test: ts.isDefaultClause(clause) ? null : ctx.lowerExpression(clause.expression),
        body,
        hasBreak,
      });
    }

    // Build effective bodies with fall-through support.
    // Work backwards: if a case has no break, its effective body = own body + next case's effective body.
    // tailBody always holds the current case's effective body, because the previous case may fall through.
    const effectiveBodies: IRStatement[][] = new Array(rawCases.length);
    let tailBody: IRStatement[] = [];
    for (let i = rawCases.length - 1; i >= 0; i--) {
      if (rawCases[i].hasBreak) {
        effectiveBodies[i] = [...rawCases[i].body];
      } else {
        effectiveBodies[i] = [...rawCases[i].body, ...tailBody];
      }
      tailBody = effectiveBodies[i];
    }

    // Separate cases and default
    let defaultBody: IRStatement[] | null = null;
    const cases: { test: IRExpression; body: IRStatement[] }[] = [];
    for (let i = 0; i < rawCases.length; i++) {
      if (rawCases[i].test === null) {
        defaultBody = effectiveBodies[i];
      } else {
        cases.push({ test: rawCases[i].test!, body: effectiveBodies[i] });
      }
    }

    let current: IRStatement | null = defaultBody ? { kind: "Block" as const, body: defaultBody } : null;

    for (let i = cases.length - 1; i >= 0; i--) {
      const c = cases[i];
      current = {
        kind: "If" as const,
        condition: {
          kind: "BinaryOp" as const, op: "===", strategy: DYNAMIC,
          left: { kind: "Identifier" as const, name: tmpName, binding: "local" as const, strategy: DYNAMIC },
          right: c.test,
        },
        then: { kind: "Block" as const, body: c.body },
        else_: current,
      };
    }

    if (current) stmts.push(current);
    // A `break` nested inside a clause (e.g. in an `if`) leaves the switch
    return { kind: "Block", body: stmts, isBreakTarget: true };
  },
};

export const forInStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isForInStatement(node),
  lower: (node, ctx) => {
    const s = node as ts.ForInStatement;
    let varName = "<forin>";
    let declKind: "let" | "const" | "var" = "const";
    if (ts.isVariableDeclarationList(s.initializer)) {
      const decl = s.initializer.declarations[0];
      if (ts.isIdentifier(decl.name)) varName = decl.name.text;
      declKind = s.initializer.flags & ts.NodeFlags.Let ? "let"
        : s.initializer.flags & ts.NodeFlags.Const ? "const" : "var";
    }

    const keysTmp = ctx.tmpName("keys");
    const iTmp = ctx.tmpName("fi");
    const objExpr = ctx.lowerExpression(s.expression);
    const body = ctx.lowerStatement(s.statement);

    return {
      kind: "Block",
      body: [
        {
          kind: "VarDecl", name: keysTmp, declKind: "const", strategy: DYNAMIC,
          init: {
            kind: "Call", strategy: DYNAMIC, thisArg: null,
            callee: { kind: "Identifier", name: "$runtime_keys", binding: "global", strategy: DYNAMIC },
            args: [objExpr],
          },
        },
        {
          kind: "For",
          init: { kind: "VarDecl", name: iTmp, declKind: "let", strategy: DYNAMIC, init: { kind: "Literal", value: 0, strategy: DYNAMIC } },
          condition: {
            kind: "BinaryOp", op: "<", strategy: DYNAMIC,
            left: { kind: "Identifier", name: iTmp, binding: "local", strategy: DYNAMIC },
            right: { kind: "PropertyAccess", property: "length", strategy: DYNAMIC, object: { kind: "Identifier", name: keysTmp, binding: "local", strategy: DYNAMIC } },
          },
          update: { kind: "UpdateOp", op: "++", prefix: true, operand: { kind: "Identifier", name: iTmp, binding: "local", strategy: DYNAMIC }, strategy: DYNAMIC },
          body: {
            kind: "Block",
            body: [
              {
                kind: "VarDecl", name: varName, declKind, strategy: DYNAMIC,
                init: { kind: "ElementAccess", strategy: DYNAMIC, object: { kind: "Identifier", name: keysTmp, binding: "local", strategy: DYNAMIC }, index: { kind: "Identifier", name: iTmp, binding: "local", strategy: DYNAMIC } },
              },
              ...(body ? [body] : []),
            ],
          },
        },
      ],
    };
  },
};

export const blockStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isBlock(node),
  lower: (node, ctx) => {
    const block = node as ts.Block;
    const result = lowerBlockWithUsing(block.statements, ctx);
    // Mark let/const VarDecls inside bare blocks as block-scoped
    markBlockScoped(result);
    return result;
  },
};

// Block scope utilities imported from ./block-scope-utils.ts

/** Lower a block of statements, handling `using` declarations by wrapping in try/finally */
function lowerBlockWithUsing(statements: ts.NodeArray<ts.Statement> | readonly ts.Statement[], ctx: LoweringContext): IRStatement {
  // Find the first `using` declaration
  let usingIndex = -1;
  for (let i = 0; i < statements.length; i++) {
    const stmt = statements[i];
    if (ts.isVariableStatement(stmt) && (stmt.declarationList.flags & ts.NodeFlags.Using)) {
      usingIndex = i;
      break;
    }
  }

  if (usingIndex === -1) {
    // No using declarations - lower normally
    const body: IRStatement[] = [];
    for (const s of statements) {
      const ir = ctx.lowerStatement(s);
      if (ir) body.push(ir);
    }
    return { kind: "Block", body };
  }

  // Found a using declaration at usingIndex
  const stmts: IRStatement[] = [];

  // Lower statements before the using decl
  for (let i = 0; i < usingIndex; i++) {
    const ir = ctx.lowerStatement(statements[i]);
    if (ir) stmts.push(ir);
  }

  // Lower the using declaration as a const
  const usingStmt = statements[usingIndex] as ts.VariableStatement;
  const usingNames: string[] = [];
  for (const decl of usingStmt.declarationList.declarations) {
    if (ts.isIdentifier(decl.name)) {
      const name = decl.name.text;
      usingNames.push(name);
      stmts.push({
        kind: "VarDecl", name, declKind: "const", strategy: DYNAMIC,
        init: decl.initializer ? ctx.lowerExpression(decl.initializer) : null,
      });
    }
  }

  // Remaining statements go into try block, recursively handling more using decls
  const remaining = statements.slice(usingIndex + 1);
  const tryBody = lowerBlockWithUsing(remaining as unknown as ts.NodeArray<ts.Statement>, ctx);

  // Build finally block: call [Symbol.dispose]() on each using variable (in reverse order)
  const finallyStmts: IRStatement[] = [];
  for (let i = usingNames.length - 1; i >= 0; i--) {
    finallyStmts.push({
      kind: "ExpressionStmt",
      expression: {
        kind: "Call", strategy: DYNAMIC,
        thisArg: { kind: "Identifier", name: usingNames[i], binding: "local", strategy: DYNAMIC },
        callee: {
          kind: "ElementAccess", strategy: DYNAMIC,
          object: { kind: "Identifier", name: usingNames[i], binding: "local", strategy: DYNAMIC },
          index: {
            kind: "PropertyAccess", strategy: DYNAMIC,
            object: { kind: "Identifier", name: "Symbol", binding: "global", strategy: DYNAMIC },
            property: "dispose",
          },
        },
        args: [],
      },
    });
  }

  stmts.push({
    kind: "TryCatchFinally",
    tryBlock: tryBody.kind === "Block" ? (tryBody as any).body : [tryBody],
    catchParam: null,
    catchBlock: null,
    finallyBlock: finallyStmts,
  });

  return { kind: "Block", body: stmts };
}

export const returnStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isReturnStatement(node),
  lower: (node, ctx) => {
    const s = node as ts.ReturnStatement;
    return { kind: "Return", value: s.expression ? ctx.lowerExpression(s.expression) : null };
  },
};

export const throwStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isThrowStatement(node),
  lower: (node, ctx) => {
    return { kind: "Throw", value: ctx.lowerExpression((node as ts.ThrowStatement).expression!) };
  },
};

// Try/catch lowerer is in ./try-catch.ts (re-exported above)

/** Recursively emit array destructuring as statements */
function emitArrayDestructStmts(
  pattern: ts.ArrayLiteralExpression, sourceVar: string,
  stmts: IRStatement[], ctx: LoweringContext,
): void {
  for (let j = 0; j < pattern.elements.length; j++) {
    const el = pattern.elements[j];
    if (ts.isOmittedExpression(el)) continue;
    const access: IRExpression = {
      kind: "ElementAccess", strategy: DYNAMIC,
      object: { kind: "Identifier", name: sourceVar, binding: "local", strategy: DYNAMIC },
      index: { kind: "Literal", value: j, strategy: DYNAMIC },
    };
    if (ts.isArrayLiteralExpression(el)) {
      const tmp = ctx.tmpName("nda");
      stmts.push({ kind: "VarDecl", name: tmp, declKind: "const" as const, strategy: DYNAMIC, init: access });
      emitArrayDestructStmts(el, tmp, stmts, ctx);
    } else if (ts.isObjectLiteralExpression(el)) {
      const tmp = ctx.tmpName("ndo");
      stmts.push({ kind: "VarDecl", name: tmp, declKind: "const" as const, strategy: DYNAMIC, init: access });
      for (const prop of el.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) {
          const name = (prop.name as any).text ?? prop.name.getText();
          stmts.push({
            kind: "ExpressionStmt",
            expression: {
              kind: "Assignment", op: "=", strategy: DYNAMIC,
              target: { kind: "Identifier", name, binding: "local", strategy: DYNAMIC },
              value: { kind: "PropertyAccess", object: { kind: "Identifier", name: tmp, binding: "local", strategy: DYNAMIC }, property: name, strategy: DYNAMIC },
            },
          });
        }
      }
    } else if (ts.isSpreadElement(el)) {
      const restValue: IRExpression = {
        kind: "Call", strategy: DYNAMIC, thisArg: null,
        callee: { kind: "PropertyAccess", object: { kind: "Identifier", name: sourceVar, binding: "local", strategy: DYNAMIC }, property: "slice", strategy: DYNAMIC },
        args: [{ kind: "Literal", value: j, strategy: DYNAMIC }],
      };
      if (ts.isObjectLiteralExpression(el.expression)) {
        // ...{0: x, length} = spread into object destructuring
        const tmp = ctx.tmpName("spread_obj");
        stmts.push({ kind: "VarDecl", name: tmp, declKind: "const" as const, strategy: DYNAMIC, init: restValue });
        emitObjectDestructStmts(el.expression, tmp, stmts, ctx);
      } else if (ts.isArrayLiteralExpression(el.expression)) {
        // ...[a, b] = spread into array destructuring
        const tmp = ctx.tmpName("spread_arr");
        stmts.push({ kind: "VarDecl", name: tmp, declKind: "const" as const, strategy: DYNAMIC, init: restValue });
        emitArrayDestructStmts(el.expression, tmp, stmts, ctx);
      } else {
        stmts.push({
          kind: "ExpressionStmt",
          expression: {
            kind: "Assignment", op: "=", strategy: DYNAMIC,
            target: ctx.lowerExpression(el.expression),
            value: restValue,
          },
        });
      }
    } else {
      stmts.push({
        kind: "ExpressionStmt",
        expression: {
          kind: "Assignment", op: "=", strategy: DYNAMIC,
          target: ctx.lowerExpression(el),
          value: access,
        },
      });
    }
  }
}

/** Emit object destructuring assignment as statements (for expression-level `...{0: x, length} = arr`) */
function emitObjectDestructStmts(
  pattern: ts.ObjectLiteralExpression, sourceVar: string,
  stmts: IRStatement[], ctx: LoweringContext,
): void {
  for (const prop of pattern.properties) {
    if (ts.isShorthandPropertyAssignment(prop)) {
      const name = (prop.name as any).text ?? prop.name.getText();
      stmts.push({
        kind: "ExpressionStmt",
        expression: {
          kind: "Assignment", op: "=", strategy: DYNAMIC,
          target: { kind: "Identifier", name, binding: "local", strategy: DYNAMIC },
          value: { kind: "PropertyAccess", object: { kind: "Identifier", name: sourceVar, binding: "local", strategy: DYNAMIC }, property: name, strategy: DYNAMIC },
        },
      });
    } else if (ts.isPropertyAssignment(prop)) {
      const key = ts.isNumericLiteral(prop.name) ? prop.name.text
        : ts.isStringLiteral(prop.name) ? prop.name.text
        : (prop.name as any).text ?? prop.name.getText();
      stmts.push({
        kind: "ExpressionStmt",
        expression: {
          kind: "Assignment", op: "=", strategy: DYNAMIC,
          target: ctx.lowerExpression(prop.initializer),
          value: { kind: "PropertyAccess", object: { kind: "Identifier", name: sourceVar, binding: "local", strategy: DYNAMIC }, property: key, strategy: DYNAMIC },
        },
      });
    }
  }
}

export const expressionStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isExpressionStatement(node),
  lower: (node, ctx) => {
    const expr = (node as ts.ExpressionStatement).expression;

    // Destructuring assignment: [a, b] = [b, a] — delegate to expression lowerer
    // which uses the iterator protocol
    if (ts.isBinaryExpression(expr)
        && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && (ts.isArrayLiteralExpression(expr.left) || ts.isObjectLiteralExpression(expr.left))) {
      return { kind: "ExpressionStmt", expression: ctx.lowerExpression(expr) };
    }

    return { kind: "ExpressionStmt", expression: ctx.lowerExpression(expr) };
  },
};

export const labeledStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isLabeledStatement(node),
  lower: (node, ctx) => {
    const s = node as ts.LabeledStatement;
    const label = s.label.text;
    const inner = ctx.lowerStatement(s.statement);
    if (inner && (inner.kind === "For" || inner.kind === "ForOf" || inner.kind === "While" || inner.kind === "DoWhile")) {
      (inner as any).label = label;
    } else if (inner) {
      // For non-loop labeled statements (blocks, if, etc.), attach the label
      // so the emitter can create a break target
      (inner as any).label = label;
    }
    return inner;
  },
};

export const breakStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isBreakStatement(node),
  lower: (node) => ({ kind: "Break", label: (node as ts.BreakStatement).label?.text ?? null }),
};

export const continueStatementLowerer: StatementLowerer = {
  isMatch: (node) => ts.isContinueStatement(node),
  lower: (node) => ({ kind: "Continue", label: (node as ts.ContinueStatement).label?.text ?? null }),
};
