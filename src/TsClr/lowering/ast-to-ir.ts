/**
 * AST-to-IR lowering: converts TypeScript AST nodes to TsClr-IR.
 * Uses the strategy pattern — each language feature is a separate lowerer.
 * Spec reference: 01-architecture.md §4, 04-ecmascript-semantics.md
 */

import * as ts from "typescript";
import type {
  IRModule, IRStatement, IRExpression, IRImport, IRExport, IRParam, EmissionStrategy,
  SourceLocation,
} from "../ir/nodes";
import type { StatementLowerer, ExpressionLowerer, LoweringContext } from "./lowerer";
import { DYNAMIC, hasStrictDirective } from "./lowerer";
import { TypeAnalyzer } from "./type-analyzer";
import { lowerObjectDestructuringFromIdent, lowerArrayDestructuringFromIdent } from "./expressions/destructuring";

// Statement lowerers
import { variableStatementLowerer } from "./statements/variables";
import { functionDeclarationLowerer } from "./statements/functions";
import { classDeclarationLowerer } from "./statements/classes";
import { enumDeclarationLowerer } from "./statements/enums";
import { namespaceDeclarationLowerer } from "./statements/namespaces";
import {
  ifStatementLowerer, whileStatementLowerer, doWhileStatementLowerer,
  forStatementLowerer, forOfStatementLowerer, forInStatementLowerer,
  switchStatementLowerer, blockStatementLowerer,
  returnStatementLowerer, throwStatementLowerer, tryStatementLowerer,
  expressionStatementLowerer, breakStatementLowerer, continueStatementLowerer,
  labeledStatementLowerer,
} from "./statements/control-flow";

// Expression lowerers
import {
  stringLiteralLowerer, numericLiteralLowerer, booleanLiteralLowerer,
  nullLiteralLowerer, undefinedLowerer, identifierLowerer,
  thisLowerer, superLowerer, newTargetLowerer, templateExpressionLowerer, taggedTemplateExpressionLowerer,
} from "./expressions/literals";
import {
  binaryExpressionLowerer, prefixUnaryLowerer, postfixUnaryLowerer,
  typeOfLowerer, deleteLowerer, voidLowerer, conditionalLowerer, spreadLowerer,
} from "./expressions/operators";
import {
  propertyAccessLowerer, elementAccessLowerer,
  callExpressionLowerer, newExpressionLowerer,
} from "./expressions/access";
import {
  objectLiteralLowerer, arrayLiteralLowerer, functionExpressionLowerer,
} from "./expressions/collections";
import {
  asExpressionLowerer, nonNullLowerer, satisfiesLowerer, parenthesizedLowerer,
} from "./expressions/type-erasure";
import { regexLiteralLowerer } from "./expressions/regex";
import { awaitExpressionLowerer } from "./expressions/async";
import { bigintLiteralLowerer } from "./expressions/bigint";
import { yieldExpressionLowerer } from "./expressions/yield";
import { classExpressionLowerer } from "./expressions/class-expression";

// === Statement lowerers registry (order matters — first match wins) ===
const STATEMENT_LOWERERS: StatementLowerer[] = [
  variableStatementLowerer,
  functionDeclarationLowerer,
  classDeclarationLowerer,
  enumDeclarationLowerer,
  namespaceDeclarationLowerer,
  labeledStatementLowerer,
  ifStatementLowerer,
  whileStatementLowerer,
  doWhileStatementLowerer,
  forStatementLowerer,
  forOfStatementLowerer,
  forInStatementLowerer,
  switchStatementLowerer,
  blockStatementLowerer,
  returnStatementLowerer,
  throwStatementLowerer,
  tryStatementLowerer,
  expressionStatementLowerer,
  breakStatementLowerer,
  continueStatementLowerer,
];

// === Expression lowerers registry (order matters — first match wins) ===
// Note: more specific matches (e.g. undefinedLowerer) must come before
// general ones (e.g. identifierLowerer) to avoid false matches.
const EXPRESSION_LOWERERS: ExpressionLowerer[] = [
  // Literals (specific before general)
  bigintLiteralLowerer,
  stringLiteralLowerer,
  numericLiteralLowerer,
  booleanLiteralLowerer,
  nullLiteralLowerer,
  undefinedLowerer,       // must be before identifierLowerer
  thisLowerer,
  superLowerer,
  newTargetLowerer,
  identifierLowerer,      // catch-all for identifiers

  // Operators
  binaryExpressionLowerer,
  prefixUnaryLowerer,
  postfixUnaryLowerer,
  typeOfLowerer,
  deleteLowerer,
  voidLowerer,
  conditionalLowerer,
  spreadLowerer,

  // Access & calls
  propertyAccessLowerer,
  elementAccessLowerer,
  callExpressionLowerer,
  newExpressionLowerer,

  // Collections, functions & classes
  objectLiteralLowerer,
  arrayLiteralLowerer,
  functionExpressionLowerer,
  classExpressionLowerer,
  taggedTemplateExpressionLowerer,
  templateExpressionLowerer,

  // Async & generators
  awaitExpressionLowerer,
  yieldExpressionLowerer,

  // Regex
  regexLiteralLowerer,

  // Type erasure (pass-through)
  parenthesizedLowerer,
  asExpressionLowerer,
  nonNullLowerer,
  satisfiesLowerer,
];

// === Statements to skip (type-only, no runtime impact) ===
function isTypeOnlyStatement(node: ts.Statement): boolean {
  return ts.isTypeAliasDeclaration(node)
    || ts.isInterfaceDeclaration(node)
    || ts.isImportDeclaration(node)
    || (ts.isExportDeclaration(node) && !!(node as ts.ExportDeclaration).isTypeOnly);
}

/**
 * Main AST-to-IR lowering orchestrator.
 * Implements LoweringContext so that individual lowerers can call back
 * for recursive lowering.
 */
export class AstToIR implements LoweringContext {
  checker: ts.TypeChecker | null;
  private typeAnalyzer: TypeAnalyzer | null;
  private tmpCounter = 0;
  isStrictContext = false;
  isGeneratorContext = false;
  pendingStatements: any[] = [];

  constructor(checker: ts.TypeChecker | null = null) {
    this.checker = checker;
    this.typeAnalyzer = checker ? new TypeAnalyzer(checker) : null;
  }

  getStrategy(node: ts.Node): EmissionStrategy {
    return this.typeAnalyzer?.getStrategy(node) ?? DYNAMIC;
  }

  tmpName(prefix: string): string {
    return `$${prefix}_${this.tmpCounter++}`;
  }

  // === Module-level entry point ===

  lowerSourceFile(sourceFile: ts.SourceFile, moduleName: string): IRModule {
    const imports: IRImport[] = [];
    const exports: IRExport[] = [];
    const body: IRStatement[] = [];

    // Detect CommonJS patterns (skip bundled files which use __modules/__require)
    const sourceText = sourceFile.text;
    const isBundled = sourceText.includes("var __modules") && sourceText.includes("function __require");
    const isCJS = !isBundled && (sourceText.includes("module.exports") ||
      (sourceText.includes("exports.") && !sourceText.includes("export ")));

    if (isCJS) {
      // Inject: var module = { exports: {} };
      body.push({
        kind: "VarDecl",
        name: "module",
        declKind: "var",
        init: {
          kind: "ObjectLiteral",
          properties: [{
            key: "exports",
            value: { kind: "ObjectLiteral", properties: [], strategy: DYNAMIC },
            isComputed: false,
            isSpread: false,
          }],
          strategy: DYNAMIC,
        },
        strategy: DYNAMIC,
      });
      // Inject: var exports = module.exports;
      body.push({
        kind: "VarDecl",
        name: "exports",
        declKind: "var",
        init: {
          kind: "PropertyAccess",
          object: { kind: "Identifier", name: "module", binding: "local", strategy: DYNAMIC },
          property: "exports",
          strategy: DYNAMIC,
        },
        strategy: DYNAMIC,
      });
    }

    // Determine module strict mode before lowering body
    const isModuleStrict = sourceFile.fileName.endsWith(".ts")
      || sourceFile.fileName.endsWith(".mjs")
      || sourceFile.statements.some(s => ts.isImportDeclaration(s) || ts.isExportDeclaration(s))
      || hasStrictDirective(sourceFile.statements);
    this.isStrictContext = isModuleStrict;

    for (const stmt of sourceFile.statements) {
      if (ts.isImportDeclaration(stmt)) {
        imports.push(this.lowerImport(stmt));
      } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
        // ESM export declaration: export { X, Y as Z } or export { X } from './module'
        this.collectExportDeclaration(stmt, exports, imports);
      } else if (ts.isExportAssignment(stmt)) {
        // export default <expression> (or export = <expression>): evaluate it into
        // a module variable and export that as "default"
        const local = "$default_export";
        body.push({
          kind: "VarDecl", name: local, declKind: "const", strategy: DYNAMIC,
          init: this.lowerExpression(stmt.expression),
        });
        exports.push({ kind: "Export", local, exported: "default", isDefault: true });
      } else {
        const irStmt = this.lowerStatement(stmt);
        if (irStmt) body.push(irStmt);
        this.collectExports(stmt, exports);
      }
    }

    if (isCJS) {
      // Mark as CJS module — export module.exports as "default"
      // The emitter should read module.exports at the end of initialization
      // and register it as the module's export value.
      exports.push({
        kind: "Export",
        local: "$cjs_module_exports",
        exported: "default",
        isDefault: true,
      });
    }

    return { kind: "Module", name: moduleName, fileName: sourceFile.fileName, imports, exports, body, isStrict: isModuleStrict };
  }

  // === Strategy-based dispatch ===

  /** Extract source location from a TypeScript AST node */
  getLoc(node: ts.Node): SourceLocation | undefined {
    const sf = node.getSourceFile();
    if (!sf) return undefined;
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart());
    return { file: sf.fileName, line: line + 1, column: character + 1 };
  }

  lowerStatement(node: ts.Statement): IRStatement | null {
    if (isTypeOnlyStatement(node)) return null;

    for (const lowerer of STATEMENT_LOWERERS) {
      if (lowerer.isMatch(node)) {
        const result = lowerer.lower(node, this);
        // Attach source location to all statements that support it
        if (result && "loc" in result && result.loc === undefined) {
          (result as any).loc = this.getLoc(node);
        } else if (result && !("loc" in result)) {
          // For statements that have loc? in their interface but lowerer didn't set it
          (result as any).loc = this.getLoc(node);
        }
        return result;
      }
    }

    // Empty statements (bare semicolons) and other no-ops
    if (ts.isEmptyStatement(node)) return null;

    throw new Error(`Unsupported statement: ${ts.SyntaxKind[node.kind]}`);
  }

  lowerExpression(node: ts.Expression): IRExpression {
    for (const lowerer of EXPRESSION_LOWERERS) {
      if (lowerer.isMatch(node)) {
        return lowerer.lower(node, this);
      }
    }

    throw new Error(`Unsupported expression: ${ts.SyntaxKind[node.kind]}`);
  }

  // === Shared helpers (available to all lowerers via LoweringContext) ===

  lowerStatements(stmts: ts.NodeArray<ts.Statement>): IRStatement[] {
    const result: IRStatement[] = [];
    for (const s of stmts) {
      const ir = this.lowerStatement(s);
      // Flush any pending statements (from generator destructuring inlining)
      // These must be inserted BEFORE the statement that generated them
      if (this.pendingStatements.length > 0) {
        result.push(...this.pendingStatements);
        this.pendingStatements = [];
      }
      if (ir) result.push(ir);
    }
    return result;
  }

  lowerParams(params: ts.NodeArray<ts.ParameterDeclaration>): IRParam[] {
    return params.map((p, i) => {
      if (ts.isObjectBindingPattern(p.name) || ts.isArrayBindingPattern(p.name)) {
        return { name: `$p${i}`, defaultValue: p.initializer ? this.lowerExpression(p.initializer) : null, isRest: false };
      }
      return {
        name: ts.isIdentifier(p.name) ? p.name.text : (p.name as ts.Identifier).text,
        defaultValue: p.initializer ? this.lowerExpression(p.initializer) : null,
        strategy: this.getStrategy(p.name),
        isRest: !!p.dotDotDotToken,
      };
    });
  }

  injectParamDestructuring(
    params: ts.NodeArray<ts.ParameterDeclaration>,
    body: IRStatement[],
  ): IRStatement[] {
    const injected: IRStatement[] = [];
    for (let i = 0; i < params.length; i++) {
      const p = params[i];
      if (ts.isObjectBindingPattern(p.name)) {
        lowerObjectDestructuringFromIdent(p.name, `$p${i}`, "const", injected, this);
      } else if (ts.isArrayBindingPattern(p.name)) {
        lowerArrayDestructuringFromIdent(p.name, `$p${i}`, "const", injected, this);
      }
    }
    if (injected.length === 0) return body;
    return [...injected, ...body];
  }

  // === Import/export helpers (not part of strategy pattern — module-level only) ===

  private lowerImport(node: ts.ImportDeclaration): IRImport {
    const source = (node.moduleSpecifier as ts.StringLiteral).text;
    const bindings: IRImport["bindings"] = [];

    if (node.importClause) {
      if (node.importClause.name) {
        bindings.push({ local: node.importClause.name.text, imported: "default" });
      }
      if (node.importClause.namedBindings) {
        if (ts.isNamespaceImport(node.importClause.namedBindings)) {
          bindings.push({ local: node.importClause.namedBindings.name.text, imported: "*" });
        } else {
          for (const el of node.importClause.namedBindings.elements) {
            bindings.push({ local: el.name.text, imported: el.propertyName?.text ?? el.name.text });
          }
        }
      }
    }

    return { kind: "Import", source, bindings };
  }

  /** Handle `export { X, Y as Z }` and `export { X } from './module'` */
  private collectExportDeclaration(
    node: ts.ExportDeclaration,
    exports: IRExport[],
    imports: IRImport[],
  ): void {
    if (!node.exportClause || !ts.isNamedExports(node.exportClause)) return;

    // export { X } from './module' — re-export from another module
    if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const source = node.moduleSpecifier.text;
      const bindings: { local: string; imported: string }[] = [];
      for (const spec of node.exportClause.elements) {
        const exported = spec.name.text;
        const imported = spec.propertyName?.text ?? spec.name.text;
        bindings.push({ local: exported, imported });
      }
      imports.push({ kind: "Import", source, bindings });
      for (const spec of node.exportClause.elements) {
        const exported = spec.name.text;
        exports.push({ kind: "Export", local: exported, exported, isDefault: false });
      }
      return;
    }

    // export { X, Y as Z } — re-export local bindings
    for (const spec of node.exportClause.elements) {
      const local = spec.propertyName?.text ?? spec.name.text;
      const exported = spec.name.text;
      exports.push({ kind: "Export", local, exported, isDefault: false });
    }
  }

  private collectExports(node: ts.Statement, exports: IRExport[]): void {
    if (!ts.canHaveModifiers(node)) return;
    const mods = ts.getModifiers(node);
    if (!mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return;

    const isDefault = mods.some(m => m.kind === ts.SyntaxKind.DefaultKeyword);

    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          exports.push({ kind: "Export", local: decl.name.text, exported: isDefault ? "default" : decl.name.text, isDefault });
        }
      }
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      exports.push({ kind: "Export", local: node.name.text, exported: isDefault ? "default" : node.name.text, isDefault });
    } else if (ts.isClassDeclaration(node) && node.name) {
      exports.push({ kind: "Export", local: node.name.text, exported: isDefault ? "default" : node.name.text, isDefault });
    }
  }
}
