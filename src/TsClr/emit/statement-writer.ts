/**
 * Statement emission handler.
 * Handles CIL emission for all IR statement types.
 *
 * Super call rewriting is in ./super-rewriter.ts
 * Local class emission is in ./local-class-emitter.ts
 */

import type { IRExpression, IRStatement, IRFunctionDecl, IRClassDecl } from "../ir/nodes";
import { DYNAMIC } from "../ir/nodes";
import { escapeILString, sanitizeName } from "./il-writer";
import { LocalClassEmitter } from "./local-class-emitter";
import { JSV, JSSTR, JSRT, JSFN, CLOSURE_ENV, FUNC3, JSEXCEPTION, ASYNC_HELPERS } from "./constants";
import { EmitState, type StatementHandler, expectedArgumentCount } from "./emit-state";

export class StatementWriter implements StatementHandler {
  constructor(private s: EmitState) {}

  emit(stmt: IRStatement): void {
    if (!stmt) return; // EmptyStatement (e.g., `if (false);`)
    // Emit source location for debugging
    const loc = (stmt as any).loc;
    if (loc) {
      this.s.w.emitComment(`${loc.file}:${loc.line}`);
    }

    // Generic labeled statement support: any statement with a .label property
    // gets a break target label (loops handle their own labels separately)
    const stmtLabel = (stmt as any).label as string | undefined;
    const isLoop = stmt.kind === "For" || stmt.kind === "ForOf" || stmt.kind === "While" || stmt.kind === "DoWhile";
    let genericLabelEnd: string | null = null;
    if (stmtLabel && !isLoop && !this.s.labeledLoops.has(stmtLabel)) {
      genericLabelEnd = `LABEL_END_${stmtLabel}_${this.s.functionCounter++}`;
      this.s.labeledLoops.set(stmtLabel, { breakLabel: genericLabelEnd, continueLabel: genericLabelEnd });
    }

    switch (stmt.kind) {
      case "Block":
        for (const s of stmt.body) this.emit(s);
        break;
      case "VarDecl":
        this.emitVarDecl(stmt);
        break;
      case "ExpressionStmt":
        // For assignments in statement position, avoid dup+pop of large JSValue struct
        if (stmt.expression.kind === "Assignment" && (stmt.expression as any).op === "=") {
          const assign = stmt.expression as any;
          // Per spec, LHS reference (base + key) must be evaluated BEFORE RHS value
          const target = this.s.expressions.preEvaluateAssignmentTarget(assign.target);
          this.s.expressions.emit(assign.value);
          this.s.expressions.emitStoreTarget(target);
        } else {
          this.s.expressions.emit(stmt.expression);
          this.s.w.emit(`pop`);
        }
        break;
      case "Return":
        if (this.s.currentFastVariant) {
          // Fast variant: return float64 directly
          if (stmt.value) {
            this.s.expressions.emitAsFloat64(stmt.value);
          } else {
            this.s.w.emit(`ldc.r8 0`);
          }
        } else {
          if (stmt.value) {
            this.s.expressions.emit(stmt.value);
          } else {
            this.s.emitLoadUndefined();
          }
        }
        if (!this.s.currentFastVariant && this.s.finallyDepth > 0 && this.s.returnLabel) {
          // Inside finally block — can't use leave or ret, must set flag and endfinally
          this.s.storeLocal("$retval");
          if (!this.s.locals.has("$finallyReturn")) this.s.addLocal("$finallyReturn", "int32");
          this.s.w.emit(`ldc.i4.1`);
          this.s.storeLocal("$finallyReturn");
          this.s.w.emit(`endfinally`);
        } else if (!this.s.currentFastVariant && this.s.tryDepth > 0 && this.s.returnLabel) {
          // Inside try/catch — can't use ret directly, must leave to return label
          this.s.storeLocal("$retval");
          if (this.s.inFinallyRewrite) {
            // In finally-rewrite path: mark that a return is pending from the try body
            if (!this.s.locals.has("$hasPendingReturn")) this.s.addLocal("$hasPendingReturn", "int32");
            this.s.w.emit(`ldc.i4.1`);
            this.s.storeLocal("$hasPendingReturn");
          }
          this.s.w.emit(`leave ${this.s.returnLabel}`);
        } else {
          this.s.w.emit(`ret`);
        }
        break;
      case "If":
        this.emitIf(stmt);
        break;
      case "While":
        this.emitWhile(stmt);
        break;
      case "DoWhile":
        this.emitDoWhile(stmt);
        break;
      case "For":
        this.emitFor(stmt);
        break;
      case "ForOf":
        this.emitForOf(stmt);
        break;
      case "Throw":
        this.s.expressions.emit(stmt.value);
        this.s.w.emit(`newobj instance void ${JSEXCEPTION}::.ctor(${JSV})`);
        this.s.w.emit(`throw`);
        break;
      case "TryCatchFinally":
        this.emitTryCatch(stmt);
        break;
      case "FunctionDecl":
        // Function declarations at non-module level become local functions
        this.emitLocalFunctionDecl(stmt);
        break;
      case "ClassDecl":
        // Class declarations at non-module level — emit as constructor function
        this.emitLocalClassDecl(stmt as any);
        break;
      case "Break":
        {
          // Use 'leave' instead of 'br' when inside a try/catch block (CIL requirement)
          const branchOp = this.s.tryDepth > 0 ? "leave" : "br";
          if (stmt.label && this.s.labeledLoops.has(stmt.label)) {
            this.s.w.emit(`${branchOp} ${this.s.labeledLoops.get(stmt.label)!.breakLabel}`);
          } else if (this.s.loopBreakStack.length > 0) {
            this.s.w.emit(`${branchOp} ${this.s.loopBreakStack[this.s.loopBreakStack.length - 1]}`);
          } else {
            this.s.w.emit(`${branchOp} BREAK_TARGET`);
          }
        }
        break;
      case "Continue":
        {
          const branchOp = this.s.tryDepth > 0 ? "leave" : "br";
          if (stmt.label && this.s.labeledLoops.has(stmt.label)) {
            this.s.w.emit(`${branchOp} ${this.s.labeledLoops.get(stmt.label)!.continueLabel}`);
          } else if (this.s.loopContinueStack.length > 0) {
            this.s.w.emit(`${branchOp} ${this.s.loopContinueStack[this.s.loopContinueStack.length - 1]}`);
          } else {
            this.s.w.emit(`${branchOp} CONTINUE_TARGET`);
          }
        }
        break;
      default:
        this.s.w.emit(`// TODO: ${(stmt as any).kind}`);
    }

    // Emit generic label end target
    if (genericLabelEnd) {
      this.s.w.emit(`${genericLabelEnd}:`);
      if (stmtLabel) this.s.labeledLoops.delete(stmtLabel);
    }
  }

  private emitVarDecl(decl: { kind: "VarDecl"; name: string; declKind?: string; init: IRExpression | null; strategy: any }): void {
    // Track const declarations for assignment enforcement
    if (decl.declKind === "const") this.s.constLocals.add(decl.name);
    // Check if we can promote to a native float64 local
    if (decl.init && this.s.canPromoteToFloat64(decl.name, decl.strategy)) {
      this.s.addLocal(decl.name, "float64");
      this.s.staticNumberLocals.add(decl.name);
      // Emit the init value as raw float64
      this.s.expressions.emitAsFloat64(decl.init);
      this.s.storeLocal(decl.name);
      return;
    }

    // If the local was already float64-promoted (e.g., duplicate var decl in another for-loop),
    // use the float64 path to avoid storing JSValue into a float64 slot
    if (decl.init && this.s.staticNumberLocals.has(decl.name)) {
      this.s.expressions.emitAsFloat64(decl.init);
      this.s.storeLocal(decl.name);
      return;
    }

    // Standard dynamic path
    if (decl.init) {
      this.s.expressions.emit(decl.init);
    } else {
      this.s.emitLoadUndefined();
    }

    if (this.s.moduleVarNames.has(decl.name) && this.s.isInModuleInit) {
      this.s.w.emit(`stsfld ${JSV} ${this.s.currentModuleClass}::${sanitizeName(decl.name)}`);
    } else {
      if (!this.s.locals.has(decl.name)) {
        this.s.addLocal(decl.name, JSV);
      }
      this.s.storeLocal(decl.name);

      if (this.s.capturedVars.has(decl.name) && this.s.locals.has("$env")) {
        this.s.syncVarToEnv(decl.name);
      }
    }
  }

  private emitIf(stmt: { condition: IRExpression; then: IRStatement; else_: IRStatement | null }): void {
    const elseLabel = this.s.w.newLabel("IF_ELSE");
    const endLabel = this.s.w.newLabel("IF_END");

    // For conditions where both operands are known float64, use native comparison (no JSValue boxing)
    const isStaticBool = stmt.condition.kind === "BinaryOp"
      && this.s.isEffectivelyFloat64((stmt.condition as any).left)
      && this.s.isEffectivelyFloat64((stmt.condition as any).right)
      && ["<", ">", "<=", ">=", "===", "!==", "==", "!="].includes((stmt.condition as any).op);
    if (isStaticBool) {
      this.s.expressions.emitRaw(stmt.condition); // produces int32 (0 or 1) — works with brfalse/brtrue
    } else {
      this.s.expressions.emit(stmt.condition);
      this.s.emitToBoolean();
    }

    if (stmt.else_) {
      this.s.w.emit(`brfalse ${elseLabel}`);
      this.emit(stmt.then);
      this.s.w.emit(`br ${endLabel}`);
      this.s.w.emit(`${elseLabel}:`);
      this.emit(stmt.else_);
      this.s.w.emit(`${endLabel}:`);
    } else {
      this.s.w.emit(`brfalse ${endLabel}`);
      this.emit(stmt.then);
      this.s.w.emit(`${endLabel}:`);
    }
  }

  private emitWhile(stmt: { condition: IRExpression; body: IRStatement; label?: string }): void {
    const condLabel = this.s.w.newLabel("WHILE_COND");
    const bodyLabel = this.s.w.newLabel("WHILE_BODY");
    const endLabel = this.s.w.newLabel("WHILE_END");

    this.s.loopBreakStack.push(endLabel);
    this.s.loopContinueStack.push(condLabel);
    if (stmt.label) {
      this.s.labeledLoops.set(stmt.label, { breakLabel: endLabel, continueLabel: condLabel });
    }

    this.s.w.emit(`br ${condLabel}`);
    this.s.w.emit(`${bodyLabel}:`);
    this.emit(stmt.body);
    this.s.w.emit(`${condLabel}:`);
    this.s.expressions.emit(stmt.condition);
    this.s.emitToBoolean();
    this.s.w.emit(`brtrue ${bodyLabel}`);
    this.s.w.emit(`${endLabel}:`);

    this.s.loopBreakStack.pop();
    this.s.loopContinueStack.pop();
    if (stmt.label) {
      this.s.labeledLoops.delete(stmt.label);
    }
  }

  private emitDoWhile(stmt: { condition: IRExpression; body: IRStatement; label?: string }): void {
    const bodyLabel = this.s.w.newLabel("DO_BODY");
    const condLabel = this.s.w.newLabel("DO_COND");
    const endLabel = this.s.w.newLabel("DO_END");

    this.s.loopBreakStack.push(endLabel);
    this.s.loopContinueStack.push(condLabel);
    if (stmt.label) {
      this.s.labeledLoops.set(stmt.label, { breakLabel: endLabel, continueLabel: condLabel });
    }

    this.s.w.emit(`${bodyLabel}:`);
    this.emit(stmt.body);
    this.s.w.emit(`${condLabel}:`);
    this.s.expressions.emit(stmt.condition);
    this.s.emitToBoolean();
    this.s.w.emit(`brtrue ${bodyLabel}`);
    this.s.w.emit(`${endLabel}:`);

    this.s.loopBreakStack.pop();
    this.s.loopContinueStack.pop();
    if (stmt.label) {
      this.s.labeledLoops.delete(stmt.label);
    }
  }

  private emitFor(stmt: { init: IRStatement | null; condition: IRExpression | null; update: IRExpression | null; body: IRStatement; label?: string }): void {
    const condLabel = this.s.w.newLabel("FOR_COND");
    const bodyLabel = this.s.w.newLabel("FOR_BODY");
    const endLabel = this.s.w.newLabel("FOR_END");
    const updateLabel = stmt.update ? this.s.w.newLabel("FOR_UPD") : condLabel;

    // Register break/continue targets — continue should jump to the update, not the condition
    this.s.loopBreakStack.push(endLabel);
    this.s.loopContinueStack.push(updateLabel);
    if (stmt.label) {
      this.s.labeledLoops.set(stmt.label, { breakLabel: endLabel, continueLabel: updateLabel });
    }

    // Detect per-iteration let scoping: is the init a let/const VarDecl that's captured?
    const perIterationVars = this.getPerIterationVars(stmt.init, stmt.body);
    let perIterSavedSlots: Map<string, number> | null = null;

    if (stmt.init) this.emit(stmt.init);
    this.s.w.emit(`br ${condLabel}`);
    this.s.w.emit(`${bodyLabel}:`);

    // Per-iteration scoping: create a fresh env at the start of each iteration
    if (perIterationVars.length > 0 && this.s.locals.has("$env")) {
      // Save old env reference, create new env, copy ALL captured vars from old env
      const oldEnvLocal = "$env_prev_" + this.s.w.newLabel("");
      if (!this.s.locals.has(oldEnvLocal)) this.s.addLocal(oldEnvLocal, CLOSURE_ENV);
      this.s.loadLocal("$env");
      this.s.storeLocal(oldEnvLocal);

      const envSize = this.s.capturedVars.size;
      this.s.w.emit(`ldc.i4 ${envSize}`);
      this.s.w.emit(`ldnull`);
      this.s.w.emit(`newobj instance void ${CLOSURE_ENV}::.ctor(int32, ${CLOSURE_ENV})`);
      this.s.storeLocal("$env");

      // Copy non-per-iteration captured vars from the old env, then sync per-iteration vars from locals
      const perIterSet = new Set(perIterationVars);
      for (const [varName, slot] of this.s.capturedVars) {
        if (perIterSet.has(varName)) {
          // Per-iteration var: sync from the local (has current iteration's value)
          this.s.syncVarToEnv(varName);
        } else {
          // Non-per-iteration var: copy from old env (retains value across iterations)
          this.s.loadLocal("$env");
          this.s.w.emit(`ldc.i4 ${slot}`);
          this.s.loadLocal(oldEnvLocal);
          this.s.w.emit(`ldc.i4 ${slot}`);
          this.s.w.emit(`callvirt instance ${JSV} ${CLOSURE_ENV}::Get(int32)`);
          this.s.w.emit(`callvirt instance void ${CLOSURE_ENV}::Set(int32, ${JSV})`);
        }
      }
    }

    this.emit(stmt.body);

    if (stmt.update) {
      this.s.w.emit(`${updateLabel}:`);
      // For per-iteration vars, temporarily remove them from capturedVars
      // so the update doesn't sync to the (per-iteration) env
      perIterSavedSlots = new Map<string, number>();
      const savedSlots = perIterSavedSlots;
      for (const varName of perIterationVars) {
        if (this.s.capturedVars.has(varName)) {
          savedSlots.set(varName, this.s.capturedVars.get(varName)!);
          this.s.capturedVars.delete(varName);
        }
      }

      // For assignments in update position, avoid dup+pop of large JSValue struct
      if (stmt.update.kind === "Assignment" && (stmt.update as any).op === "=") {
        const assign = stmt.update as any;
        this.s.expressions.emit(assign.value);
        this.s.expressions.emitStoreTarget(assign.target);
      } else {
        this.s.expressions.emit(stmt.update);
        this.s.w.emit(`pop`);
      }

      // Restore capturedVars
      for (const [name, slot] of savedSlots) {
        this.s.capturedVars.set(name, slot);
      }
      // Temporarily remove per-iteration vars from capturedVars for the condition check
      // so the condition reads from locals (with updated values) not from ClosureEnv (stale)
      for (const varName of perIterationVars) {
        if (this.s.capturedVars.has(varName)) {
          savedSlots.set(varName, this.s.capturedVars.get(varName)!);
          this.s.capturedVars.delete(varName);
        }
      }
    }
    this.s.w.emit(`${condLabel}:`);
    if (stmt.condition) {
      // Use static comparison if both operands are float64 — produces int32 directly
      const isStaticCond = stmt.condition.kind === "BinaryOp"
        && this.s.isEffectivelyFloat64((stmt.condition as any).left)
        && this.s.isEffectivelyFloat64((stmt.condition as any).right)
        && ["<", ">", "<=", ">=", "===", "!=="].includes((stmt.condition as any).op);

      if (isStaticCond) {
        this.s.expressions.emitRaw(stmt.condition); // produces int32 (0/1)
      } else {
        this.s.expressions.emit(stmt.condition);
        this.s.emitToBoolean();
      }
      this.s.w.emit(`brtrue ${bodyLabel}`);
    } else {
      this.s.w.emit(`br ${bodyLabel}`); // infinite loop
    }
    // Restore per-iteration vars in capturedVars for the body
    if (perIterSavedSlots) {
      for (const [name, slot] of perIterSavedSlots) {
        this.s.capturedVars.set(name, slot);
      }
    }
    this.s.w.emit(`${endLabel}:`);

    // Unregister break/continue targets
    this.s.loopBreakStack.pop();
    this.s.loopContinueStack.pop();
    if (stmt.label) {
      this.s.labeledLoops.delete(stmt.label);
    }
  }

  /** Find variables declared in a for-init or first body VarDecl that are captured by closures */
  private getPerIterationVars(init: IRStatement | null, body?: IRStatement): string[] {
    const vars: string[] = [];
    // Check init
    if (init) {
      if (init.kind === "Block") {
        for (const s of init.body) {
          if (s.kind === "VarDecl" && s.declKind === "let" && this.s.capturedVars.has(s.name)) {
            vars.push(s.name);
          }
        }
      } else if (init.kind === "VarDecl" && init.declKind === "let" && this.s.capturedVars.has(init.name)) {
        vars.push(init.name);
      }
    }
    // Also check body for let VarDecls from for-in lowering (the loop variable is inside the body)
    // Only check 'let' — 'const' body vars are already per-iteration by block scoping
    if (body && body.kind === "Block") {
      for (const s of (body as any).body) {
        if (s.kind === "VarDecl" && s.declKind === "let"
            && this.s.capturedVars.has(s.name)) {
          vars.push(s.name);
        }
      }
    }
    return vars;
  }

  private emitForOf(stmt: { variable: string; iterable: IRExpression; body: IRStatement; label?: string; isAwait?: boolean }): void {
    // Iterator protocol: get iterator, call .next() in a loop, check .done
    if (!this.s.locals.has(stmt.variable)) {
      this.s.addLocal(stmt.variable, JSV);
    }
    const iterLocal = "$forof_iter_" + this.s.w.newLabel("");
    const resultLocal = "$forof_result_" + this.s.w.newLabel("");
    this.s.addLocal(iterLocal, JSV);
    this.s.addLocal(resultLocal, JSV);

    // Get the iterator: JSRuntime.GetIterator(iterable)
    this.s.expressions.emit(stmt.iterable);
    this.s.w.emit(`call ${JSV} ${JSRT}::GetIterator(${JSV})`);
    this.s.storeLocal(iterLocal);

    // Hoist: resolve iterator.next() function once before the loop
    const nextFnLocal = "$forof_nextFn_" + this.s.w.newLabel("");
    this.s.addLocal(nextFnLocal, JSV);
    this.s.loadLocal(iterLocal);
    this.s.w.emit(`ldstr "next"`);
    this.s.w.emit(`call ${JSV} ${JSV}::GetProp(${JSV}, string)`);
    this.s.storeLocal(nextFnLocal);

    const condLabel = this.s.w.newLabel("FOROF_COND");
    const bodyLabel = this.s.w.newLabel("FOROF_BODY");
    const endLabel = this.s.w.newLabel("FOROF_END");

    this.s.loopBreakStack.push(endLabel);
    this.s.loopContinueStack.push(condLabel);
    if (stmt.label) {
      this.s.labeledLoops.set(stmt.label, { breakLabel: endLabel, continueLabel: condLabel });
    }

    // The iterator must be closed when the body exits the loop early (break, return,
    // throw, outer continue). CIL runs a finally block on every such exit; the flag
    // is set only while the body runs, so normal completion does not close.
    const openLocal = "$forof_open_" + this.s.w.newLabel("");
    this.s.addLocal(openLocal, "int32");
    this.s.tryDepth++;
    if (!this.s.returnLabel) {
      this.s.returnLabel = this.s.w.newLabel("FUNC_RETURN");
      if (!this.s.locals.has("$retval")) this.s.addLocal("$retval", JSV);
    }
    this.s.w.emit(`ldc.i4.0`);
    this.s.storeLocal(openLocal);
    this.s.w.emit(`.try`);
    this.s.w.emit(`{`);
    this.s.w.indent();

    this.s.w.emit(`${condLabel}:`);
    this.s.w.emit(`ldc.i4.0`);
    this.s.storeLocal(openLocal);
    // result = nextFn.call(iterator) — uses hoisted next function + 0-arg Call overload
    this.s.loadLocal(nextFnLocal);
    this.s.loadLocal(iterLocal);
    this.s.w.emit(`call ${JSV} ${JSV}::CallFunc0(${JSV}, ${JSV})`);
    this.s.storeLocal(resultLocal);

    // Check result.done
    this.s.loadLocal(resultLocal);
    this.s.w.emit(`ldstr "done"`);
    this.s.w.emit(`call ${JSV} ${JSV}::GetProp(${JSV}, string)`);
    this.s.w.emit(`call bool ${JSV}::ToBool(${JSV})`);
    const moreLabel = this.s.w.newLabel("FOROF_MORE");
    this.s.w.emit(`brfalse ${moreLabel}`);
    this.s.w.emit(`leave ${endLabel}`);
    this.s.w.emit(`${moreLabel}:`);

    // variable = result.value
    this.s.loadLocal(resultLocal);
    this.s.w.emit(`ldstr "value"`);
    this.s.w.emit(`call ${JSV} ${JSV}::GetProp(${JSV}, string)`);
    // for-await-of: unwrap the Promise value
    if (stmt.isAwait) {
      this.s.w.emit(`call ${JSV} ${ASYNC_HELPERS}::AwaitSync(${JSV})`);
    }
    this.s.storeLocal(stmt.variable);

    // Sync to ClosureEnv if the loop variable is captured by inner closures
    if (this.s.capturedVars.has(stmt.variable)) {
      const slot = this.s.capturedVars.get(stmt.variable)!;
      this.s.loadLocal("$env");
      this.s.w.emit(`ldc.i4 ${slot}`);
      this.s.loadLocal(stmt.variable);
      this.s.w.emit(`callvirt instance void ${CLOSURE_ENV}::Set(int32, ${JSV})`);
    }

    this.s.w.emit(`ldc.i4.1`);
    this.s.storeLocal(openLocal);
    this.emit(stmt.body);

    this.s.w.emit(`br ${condLabel}`);
    this.s.w.dedent();
    this.s.w.emit(`}`);
    this.s.w.emit(`finally`);
    this.s.w.emit(`{`);
    this.s.w.indent();
    const closedLabel = this.s.w.newLabel("FOROF_CLOSED");
    this.s.loadLocal(openLocal);
    this.s.w.emit(`brfalse ${closedLabel}`);
    this.s.loadLocal(iterLocal);
    this.s.w.emit(`call ${JSV} ${JSRT}::IteratorCloseSafe(${JSV})`);
    this.s.w.emit(`pop`);
    this.s.w.emit(`${closedLabel}:`);
    this.s.w.emit(`endfinally`);
    this.s.w.dedent();
    this.s.w.emit(`}`);
    this.s.w.emit(`${endLabel}:`);
    this.s.tryDepth--;

    this.s.loopBreakStack.pop();
    this.s.loopContinueStack.pop();
    if (stmt.label) {
      this.s.labeledLoops.delete(stmt.label);
    }
  }

  /** Check if IR statements contain any Return nodes (recursively) */
  private static hasReturn(stmts: IRStatement[]): boolean {
    for (const s of stmts) {
      if (s.kind === "Return") return true;
      if (s.kind === "Block" && StatementWriter.hasReturn(s.body)) return true;
      if (s.kind === "If") {
        if (StatementWriter.hasReturn([s.then])) return true;
        if (s.else_ && StatementWriter.hasReturn([s.else_])) return true;
      }
      if ((s.kind === "While" || s.kind === "DoWhile" || s.kind === "For" || s.kind === "ForOf")
          && StatementWriter.hasReturn([s.body])) return true;
      if (s.kind === "TryCatchFinally") {
        if (StatementWriter.hasReturn(s.tryBlock)) return true;
        if (s.catchBlock && StatementWriter.hasReturn(s.catchBlock)) return true;
        if (s.finallyBlock && StatementWriter.hasReturn(s.finallyBlock)) return true;
      }
    }
    return false;
  }

  private emitTryCatch(stmt: { tryBlock: IRStatement[]; catchParam: string | null; catchBlock: IRStatement[] | null; finallyBlock: IRStatement[] | null }): void {
    const endTry = this.s.w.newLabel("END_TRY");

    // Track try depth so return statements use leave instead of ret
    this.s.tryDepth++;
    if (!this.s.returnLabel) {
      this.s.returnLabel = this.s.w.newLabel("FUNC_RETURN");
      if (!this.s.locals.has("$retval")) this.s.addLocal("$retval", JSV);
    }

    // If the finally block contains return statements, we can't use a CIL finally handler
    // (CIL finally handlers always re-throw pending exceptions via endfinally).
    // Instead, convert to try/catch and run the finally body as normal code after.
    const finallyHasReturn = stmt.finallyBlock && StatementWriter.hasReturn(stmt.finallyBlock);

    if (stmt.catchBlock && stmt.finallyBlock) {
      if (finallyHasReturn) {
        // Emit as: try { try { ... } catch { ... } } catch(System.Exception) { stloc $pendingEx }
        // Then run finally body as normal code, then check if we need to re-throw
        if (!this.s.locals.has("$pendingEx")) this.s.addLocal("$pendingEx", "class [System.Runtime]System.Exception");
        if (!this.s.locals.has("$hasPendingEx")) this.s.addLocal("$hasPendingEx", "int32");
        if (!this.s.locals.has("$finallyReturn")) this.s.addLocal("$finallyReturn", "int32");

        const afterCatch = this.s.w.newLabel("AFTER_CATCH");

        // Redirect returns inside try/catch to go through finally body
        const savedReturnLabel = this.s.returnLabel;
        const savedInFinallyRewrite = this.s.inFinallyRewrite;
        this.s.returnLabel = afterCatch;
        this.s.inFinallyRewrite = true;

        this.s.w.emit(`.try`);
        this.s.w.emit(`{`);
        this.s.w.indent();

        // Inner try/catch for the JS catch block
        this.s.w.emit(`.try`);
        this.s.w.emit(`{`);
        this.s.w.indent();
        for (const s of stmt.tryBlock) this.emit(s);
        this.s.w.emit(`leave ${afterCatch}`);
        this.s.w.dedent();
        this.s.w.emit(`}`);

        this.s.w.emit(`catch ${JSEXCEPTION}`);
        this.s.w.emit(`{`);
        this.s.w.indent();
        if (stmt.catchParam) {
          if (!this.s.locals.has(stmt.catchParam)) this.s.addLocal(stmt.catchParam, JSV);
          this.s.w.emit(`callvirt instance ${JSV} ${JSEXCEPTION}::get_ErrorValue()`);
          this.s.storeLocal(stmt.catchParam);
        } else {
          this.s.w.emit(`pop`);
        }
        for (const s of stmt.catchBlock) this.emit(s);
        this.s.w.emit(`leave ${afterCatch}`);
        this.s.w.dedent();
        this.s.w.emit(`}`);

        this.s.w.emit(`leave ${afterCatch}`);
        this.s.w.dedent();
        this.s.w.emit(`}`);

        // Outer catch to capture any exception for the finally body
        this.s.w.emit(`catch [System.Runtime]System.Exception`);
        this.s.w.emit(`{`);
        this.s.w.indent();
        this.s.storeLocal("$pendingEx");
        this.s.w.emit(`ldc.i4.1`);
        this.s.storeLocal("$hasPendingEx");
        this.s.w.emit(`leave ${afterCatch}`);
        this.s.w.dedent();
        this.s.w.emit(`}`);

        this.s.w.emit(`${afterCatch}:`);
        this.s.tryDepth--;
        this.s.returnLabel = savedReturnLabel;
        this.s.inFinallyRewrite = savedInFinallyRewrite;

        // Finally body runs as normal code (can use ret/leave)
        for (const s of stmt.finallyBlock) this.emit(s);

        // After finally body: check flags in priority order
        this.emitFinallyRewriteEpilogue();
        return;
      } else {
        // CIL requires nested try for try/catch/finally
        this.s.w.emit(`.try`);
        this.s.w.emit(`{`);
        this.s.w.indent();

        this.s.w.emit(`.try`);
        this.s.w.emit(`{`);
        this.s.w.indent();
        for (const s of stmt.tryBlock) this.emit(s);
        this.s.w.emit(`leave ${endTry}`);
        this.s.w.dedent();
        this.s.w.emit(`}`);

        this.s.w.emit(`catch ${JSEXCEPTION}`);
        this.s.w.emit(`{`);
        this.s.w.indent();
        if (stmt.catchParam) {
          if (!this.s.locals.has(stmt.catchParam)) this.s.addLocal(stmt.catchParam, JSV);
          this.s.w.emit(`callvirt instance ${JSV} ${JSEXCEPTION}::get_ErrorValue()`);
          this.s.storeLocal(stmt.catchParam);
        } else {
          this.s.w.emit(`pop`);
        }
        for (const s of stmt.catchBlock) this.emit(s);
        this.s.w.emit(`leave ${endTry}`);
        this.s.w.dedent();
        this.s.w.emit(`}`);

        this.s.w.emit(`leave ${endTry}`);
        this.s.w.dedent();
        this.s.w.emit(`}`);

        this.s.w.emit(`finally`);
        this.s.w.emit(`{`);
        this.s.w.indent();
        this.s.finallyDepth++;
        for (const s of stmt.finallyBlock) this.emit(s);
        this.s.finallyDepth--;
        this.s.w.emit(`endfinally`);
        this.s.w.dedent();
        this.s.w.emit(`}`);
      }
    } else if (finallyHasReturn) {
      // try/finally where finally has return — same try/catch rewrite
      if (!this.s.locals.has("$pendingEx")) this.s.addLocal("$pendingEx", "class [System.Runtime]System.Exception");
      if (!this.s.locals.has("$hasPendingEx")) this.s.addLocal("$hasPendingEx", "int32");
      if (!this.s.locals.has("$finallyReturn")) this.s.addLocal("$finallyReturn", "int32");

      const afterCatch = this.s.w.newLabel("AFTER_CATCH");

      // Redirect returns inside try to go through finally body
      const savedReturnLabel = this.s.returnLabel;
      const savedInFinallyRewrite = this.s.inFinallyRewrite;
      this.s.returnLabel = afterCatch;
      this.s.inFinallyRewrite = true;

      this.s.w.emit(`.try`);
      this.s.w.emit(`{`);
      this.s.w.indent();
      for (const s of stmt.tryBlock) this.emit(s);
      this.s.w.emit(`leave ${afterCatch}`);
      this.s.w.dedent();
      this.s.w.emit(`}`);

      this.s.w.emit(`catch [System.Runtime]System.Exception`);
      this.s.w.emit(`{`);
      this.s.w.indent();
      this.s.storeLocal("$pendingEx");
      this.s.w.emit(`ldc.i4.1`);
      this.s.storeLocal("$hasPendingEx");
      this.s.w.emit(`leave ${afterCatch}`);
      this.s.w.dedent();
      this.s.w.emit(`}`);

      this.s.w.emit(`${afterCatch}:`);
      this.s.tryDepth--;
      this.s.returnLabel = savedReturnLabel;
      this.s.inFinallyRewrite = savedInFinallyRewrite;

      // Finally body runs as normal code
      for (const s of stmt.finallyBlock!) this.emit(s);

      this.emitFinallyRewriteEpilogue();
      return;
    } else {
      this.s.w.emit(`.try`);
      this.s.w.emit(`{`);
      this.s.w.indent();
      for (const s of stmt.tryBlock) this.emit(s);
      this.s.w.emit(`leave ${endTry}`);
      this.s.w.dedent();
      this.s.w.emit(`}`);

      if (stmt.catchBlock) {
        const isCatchAll = (stmt as any).catchAll;
        if (isCatchAll) {
          this.s.w.emit(`catch [System.Runtime]System.Exception`);
          this.s.w.emit(`{`);
          this.s.w.indent();
          this.s.w.emit(`pop`);
          const closeStmts = stmt.catchBlock.filter((s: any) => s.kind !== "Throw");
          for (const s of closeStmts) this.emit(s);
          this.s.w.emit(`rethrow`);
          this.s.w.dedent();
          this.s.w.emit(`}`);
        } else {
          this.s.w.emit(`catch ${JSEXCEPTION}`);
          this.s.w.emit(`{`);
          this.s.w.indent();
          if (stmt.catchParam) {
            if (!this.s.locals.has(stmt.catchParam)) this.s.addLocal(stmt.catchParam, JSV);
            this.s.w.emit(`callvirt instance ${JSV} ${JSEXCEPTION}::get_ErrorValue()`);
            this.s.storeLocal(stmt.catchParam);
          } else {
            this.s.w.emit(`pop`);
          }
          for (const s of stmt.catchBlock) this.emit(s);
          this.s.w.emit(`leave ${endTry}`);
          this.s.w.dedent();
          this.s.w.emit(`}`);
        }
      }

      if (stmt.finallyBlock) {
        this.s.w.emit(`finally`);
        this.s.w.emit(`{`);
        this.s.w.indent();
        this.s.finallyDepth++;
        for (const s of stmt.finallyBlock) this.emit(s);
        this.s.finallyDepth--;
        this.s.w.emit(`endfinally`);
        this.s.w.dedent();
        this.s.w.emit(`}`);
      }
    }

    this.s.w.emit(`${endTry}:`);
    this.s.tryDepth--;
  }

  /** Emit the epilogue after a finally-rewrite body: check finallyReturn, pendingException, pendingReturn */
  private emitFinallyRewriteEpilogue(): void {
    // 1. If finally body explicitly returned, do the return (overrides everything)
    if (this.s.locals.has("$finallyReturn")) {
      this.s.loadLocal("$finallyReturn");
      const skipFinallyRet = this.s.w.newLabel("SKIP_FRET");
      this.s.w.emit(`brfalse ${skipFinallyRet}`);
      this.s.w.emit(`ldc.i4.0`);
      this.s.storeLocal("$finallyReturn");
      if (this.s.locals.has("$hasPendingEx")) { this.s.w.emit(`ldc.i4.0`); this.s.storeLocal("$hasPendingEx"); }
      if (this.s.locals.has("$hasPendingReturn")) { this.s.w.emit(`ldc.i4.0`); this.s.storeLocal("$hasPendingReturn"); }
      this.s.loadLocal("$retval");
      if (this.s.tryDepth > 0 && this.s.returnLabel) {
        this.s.storeLocal("$retval");
        this.s.w.emit(`leave ${this.s.returnLabel}`);
      } else {
        this.s.w.emit(`ret`);
      }
      this.s.w.emit(`${skipFinallyRet}:`);
    }

    // 2. If there was a pending exception (and finally didn't override), re-throw
    if (this.s.locals.has("$hasPendingEx")) {
      this.s.loadLocal("$hasPendingEx");
      const skipRethrow = this.s.w.newLabel("SKIP_RETHROW");
      this.s.w.emit(`brfalse ${skipRethrow}`);
      this.s.w.emit(`ldc.i4.0`);
      this.s.storeLocal("$hasPendingEx");
      this.s.loadLocal("$pendingEx");
      this.s.w.emit(`throw`);
      this.s.w.emit(`${skipRethrow}:`);
    }

    // 3. If there was a pending return from the try body, do the return
    if (this.s.locals.has("$hasPendingReturn")) {
      this.s.loadLocal("$hasPendingReturn");
      const skipPendingRet = this.s.w.newLabel("SKIP_PRET");
      this.s.w.emit(`brfalse ${skipPendingRet}`);
      this.s.w.emit(`ldc.i4.0`);
      this.s.storeLocal("$hasPendingReturn");
      this.s.loadLocal("$retval");
      if (this.s.tryDepth > 0 && this.s.returnLabel) {
        this.s.storeLocal("$retval");
        this.s.w.emit(`leave ${this.s.returnLabel}`);
      } else {
        this.s.w.emit(`ret`);
      }
      this.s.w.emit(`${skipPendingRet}:`);
    }
  }

  private emitLocalFunctionDecl(fn: IRFunctionDecl): void {
    // Create a JSFunction from the module-level static method
    const lambdaName = `$lambda_${fn.name}_${this.s.functionCounter++}`;

    // Build closure slot map for captures
    let lambdaSlotMap: Map<string, number> | undefined;
    if (fn.closureCaptures && fn.closureCaptures.length > 0) {
      lambdaSlotMap = new Map();
      for (const name of fn.closureCaptures) {
        if (this.s.capturedVars.has(name)) {
          lambdaSlotMap.set(name, this.s.capturedVars.get(name)!);
        }
      }
    }

    this.s.pendingFunctions.push({ name: lambdaName, decl: fn, closureSlotMap: lambdaSlotMap });

    this.s.w.emit(`ldnull`);
    this.s.w.emit(`ldftn ${JSV} ${this.s.currentModuleClass}::${sanitizeName(lambdaName)}(${JSV}, ${JSV}[])`);
    this.s.w.emit(`newobj instance void ${FUNC3}::.ctor(object, native int)`);
    this.s.w.emit(`ldstr "${escapeILString(fn.name)}"`);
    this.s.w.emit(`ldc.i4 ${expectedArgumentCount(fn.params)}`);
    this.s.emitNewJSFunctionFromStack();

    // If the function captures variables from the enclosing scope, set the ClosureEnv
    const hasClosure = fn.closureCaptures && fn.closureCaptures.length > 0 && this.s.capturedVars.size > 0;
    if (hasClosure && this.s.locals.has("$env")) {
      this.s.w.emit(`dup`);
      this.s.loadLocal("$env");
      this.s.w.emit(`callvirt instance void ${JSFN}::set_ClosureEnv(${CLOSURE_ENV})`);
    }

    this.s.emitWrapObject();
    this.s.storeLocal(fn.name);
  }

  private emitLocalClassDecl(cls: IRClassDecl): void {
    const emitter = new LocalClassEmitter(this.s, (fn) => this.emitLocalFunctionDecl(fn));
    emitter.emit(cls);
  }
}
