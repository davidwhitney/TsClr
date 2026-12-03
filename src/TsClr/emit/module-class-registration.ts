/**
 * Module-level class registration.
 * Handles emitting CIL for class constructors, static methods, static accessors,
 * prototype methods, prototype chain setup, static properties, and decorators
 * for classes declared at the module level.
 */

import type { IRIdentifier, IRClassDecl } from "../ir/nodes";
import { DYNAMIC } from "../ir/nodes";
import { rewriteSuperCalls, rewriteSuperStaticAccess } from "./super-rewriter";
import { escapeILString, sanitizeName } from "./il-writer";
import { JSV, JSOBJ, JSRT, REALM, FUNC3 } from "./constants";
import { EmitState, expectedArgumentCount } from "./emit-state";


export class ModuleClassRegistration {
  constructor(private s: EmitState, private className: string) {}

  emitClassRegistration(stmt: IRClassDecl): void {
    const className = this.className;

    // Validate the heritage value is a valid constructor (ES §15.7.11 step 5)
    if (stmt.superClass && stmt.superClass.kind === "Identifier") {
      this.emitSuperClassValue(stmt.superClass, className);
      this.s.w.emit(`call void ${JSRT}::ValidateClassHeritage(${JSV})`);
    }

    // Pre-compute computed field keys at class definition time (ES §14.5.14 step 27).
    // Per spec, ToPropertyKey is called during ClassDefinitionEvaluation, not in the constructor.
    for (const prop of stmt.properties) {
      if (prop.isComputed && prop.computedKey) {
        const keyFieldName = `$cpk_${stmt.name}_${this.s.functionCounter++}`;
        this.s.w.emit(`// pre-compute field key for ${prop.name}`);
        this.s.expressions.emit(prop.computedKey);
        this.s.w.emit(`call string [TsClr.Runtime]TsClr.Runtime.CilBinding.JSObject::ToPropertyKey(${JSV})`);
        this.s.w.emit(`call ${JSV} ${JSV}::FromString(string)`);
        this.s.w.emit(`stsfld ${JSV} ${sanitizeName(className)}::${sanitizeName(keyFieldName)}`);
        this.s.deferredStaticFields.push(`.field public static ${JSV} ${sanitizeName(keyFieldName)}`);
        // Tag the property so the class-writer can find it
        (prop as any)._precomputedKeyField = keyFieldName;
      }
    }

    // Create constructor function
    this.s.w.emit(`ldnull`);
    this.s.w.emit(`ldftn ${JSV} ${sanitizeName(className)}::${sanitizeName("$ctor_" + stmt.name)}(${JSV}, ${JSV}[])`);
    this.s.w.emit(`newobj instance void ${FUNC3}::.ctor(object, native int)`);
    this.s.w.emit(`ldstr "${escapeILString(stmt.name)}"`);
    this.s.w.emit(`ldc.i4.0`);
    this.s.emitNewJSFunctionFromStack();

    this.emitStaticMethods(stmt, className);
    this.emitPrototypeSetup(stmt, className);

    this.s.emitWrapObject();
    this.s.w.emit(`stsfld ${JSV} ${sanitizeName(className)}::${sanitizeName(stmt.name)}`);

    // Set C.prototype.constructor = C (non-enumerable, per ES spec)
    this.s.w.emit(`ldsfld ${JSV} ${sanitizeName(className)}::${sanitizeName(stmt.name)}`);
    this.s.w.emit(`ldstr "prototype"`);
    this.s.w.emit(`call ${JSV} ${JSV}::GetProp(${JSV}, string)`);
    this.s.w.emit(`ldstr "constructor"`);
    this.s.w.emit(`ldsfld ${JSV} ${sanitizeName(className)}::${sanitizeName(stmt.name)}`);
    this.s.w.emit(`call void ${JSV}::SetPropNonEnum(${JSV}, string, ${JSV})`);

    this.emitStaticProperties(stmt, className);
    this.emitPrototypeMethods(stmt, className);
    this.emitDecorators(stmt, className);
  }

  private emitStaticMethods(stmt: IRClassDecl, className: string): void {
    const { normalMethods, accessors } = this.separateAccessors(stmt.staticMethods);

    for (const sm of normalMethods) {
      const safeName = sm.name.replace(/[^a-zA-Z0-9_]/g, '_');
      const smLambda = `$static_${stmt.name}_${safeName}_${this.s.functionCounter++}`;
      // Always apply super static rewriting — super in static methods resolves via
      // Object.getPrototypeOf(ClassName) at runtime (works even without explicit extends)
      const smBody = rewriteSuperStaticAccess(sm.body, stmt.name);
      this.s.pendingFunctions.push({
        name: smLambda,
        decl: {
          kind: "FunctionDecl", name: smLambda, params: sm.params, body: smBody,
          isArrow: false, isGenerator: sm.isGenerator ?? false, isAsync: sm.isAsync ?? false,
          closureCaptures: [], strategy: DYNAMIC,
        }
      });

      this.s.w.emit(`dup`);
      this.s.emitWrapObject();
      if (sm.isComputed && sm.computedKey) {
        this.s.expressions.emit(sm.computedKey);
      } else {
        this.s.w.emit(`ldstr "${escapeILString(sm.name)}"`);
      }
      this.s.w.emit(`ldnull`);
      this.s.w.emit(`ldftn ${JSV} ${sanitizeName(className)}::${sanitizeName(smLambda)}(${JSV}, ${JSV}[])`);
      this.s.w.emit(`newobj instance void ${FUNC3}::.ctor(object, native int)`);
      this.s.w.emit(`ldstr "${escapeILString(sm.name)}"`);
      this.s.w.emit(`ldc.i4 ${expectedArgumentCount(sm.params)}`);
      this.s.emitNewJSFunctionFromStack();
      this.s.emitWrapObject();
      if (sm.isComputed && sm.computedKey) {
        this.s.emitSetPropNonEnumJSV();
      } else {
        this.s.emitSetPropNonEnum();
      }
    }

    // Static accessor properties
    for (const [name, acc] of accessors) {
      const isComputedAcc = !!(acc.getter?.isComputed || acc.setter?.isComputed);
      const computedKey = acc.getter?.computedKey || acc.setter?.computedKey;
      this.s.w.emit(`dup`);
      this.s.emitWrapObject();
      if (isComputedAcc && computedKey) {
        this.s.expressions.emit(computedKey);
      } else {
        this.s.w.emit(`ldstr "${escapeILString(name)}"`);
      }

      for (const type of ["getter", "setter"] as const) {
        const accMethod = acc[type];
        if (accMethod) {
          const lambdaName = `$static_${stmt.name}_${type === "getter" ? "get" : "set"}_${name}_${this.s.functionCounter++}`;
          const accBody = rewriteSuperStaticAccess(accMethod.body, stmt.name);
          this.s.pendingFunctions.push({
            name: lambdaName,
            decl: {
              kind: "FunctionDecl", name: lambdaName, params: accMethod.params, body: accBody,
              isArrow: false, isGenerator: false, isAsync: false, closureCaptures: [], strategy: DYNAMIC,
            }
          });
          this.s.w.emit(`ldnull`);
          this.s.w.emit(`ldftn ${JSV} ${sanitizeName(className)}::${sanitizeName(lambdaName)}(${JSV}, ${JSV}[])`);
          this.s.w.emit(`newobj instance void ${FUNC3}::.ctor(object, native int)`);
          this.s.w.emit(`ldstr "${type === "getter" ? "get" : "set"} ${escapeILString(name)}"`);
          this.s.w.emit(`ldc.i4.${type === "getter" ? "0" : "1"}`);
          this.s.emitNewJSFunctionFromStack();
          this.s.emitWrapObject();
        } else {
          this.s.emitLoadUndefined();
        }
      }

      if (isComputedAcc && computedKey) {
        this.s.w.emit(`call void ${JSRT}::DefineAccessorJSV(${JSV}, ${JSV}, ${JSV}, ${JSV})`);
      } else {
        this.s.w.emit(`call void ${JSRT}::DefineAccessor(${JSV}, string, ${JSV}, ${JSV})`);
      }
    }
  }

  /** Load the parent constructor: a variable of this module, an import or a global */
  private emitSuperClassValue(superClass: IRIdentifier, className: string): void {
    if (this.s.moduleVarNames.has(superClass.name) && !this.s.importBindings.has(superClass.name)) {
      this.s.w.emit(`ldsfld ${JSV} ${sanitizeName(className)}::${sanitizeName(superClass.name)}`);
    } else {
      this.s.expressions.emit(superClass);
    }
  }

  private emitPrototypeSetup(stmt: IRClassDecl, className: string): void {
    this.s.w.emit(`dup`);
    this.s.emitWrapObject();
    this.s.w.emit(`ldstr "prototype"`);
    this.s.emitCreateObject();

    if (stmt.superClass && stmt.superClass.kind === "Identifier") {
      this.s.w.emit(`dup`);
      this.emitSuperClassValue(stmt.superClass, className);
      this.s.w.emit(`ldstr "prototype"`);
      this.s.w.emit(`call ${JSV} ${JSV}::GetProp(${JSV}, string)`);
      this.s.emitSetPrototype();
    }

    this.s.emitWrapObject();
    this.s.emitSetPropAndPop();
  }

  private emitStaticProperties(stmt: IRClassDecl, className: string): void {
    if (!stmt.staticProperties || stmt.staticProperties.length === 0) return;
    for (const sp of stmt.staticProperties) {
      this.s.w.emit(`ldsfld ${JSV} ${sanitizeName(className)}::${sanitizeName(stmt.name)}`);
      if (sp.isComputed && sp.computedKey) {
        this.s.expressions.emit(sp.computedKey);
        // Static computed field named "prototype" is a TypeError (ES §14.5.14)
        this.s.w.emit(`dup`);
        this.s.w.emit(`call string ${JSV}::ToStr(${JSV})`);
        this.s.w.emit(`ldstr "prototype"`);
        this.s.w.emit(`call bool [System.Runtime]System.String::op_Equality(string, string)`);
        const notProtoField = this.s.w.newLabel("NOT_PROTO_F");
        this.s.w.emit(`brfalse ${notProtoField}`);
        this.s.w.emit(`ldstr "Classes may not have a static property named 'prototype'"`);
        this.s.w.emit(`newobj instance void [TsClr.Runtime]TsClr.Runtime.CilBinding.JSTypeError::.ctor(string)`);
        this.s.w.emit(`throw`);
        this.s.w.emit(`${notProtoField}:`);
      } else {
        this.s.w.emit(`ldstr "${escapeILString(sp.name)}"`);
      }
      if (sp.init) {
        this.s.expressions.emit(sp.init);
      } else {
        this.s.emitLoadUndefined();
      }
      if (sp.isComputed && sp.computedKey) {
        this.s.emitSetPropJSVAndPop();
      } else if (sp.name.startsWith("__priv_")) {
        this.s.emitSetPropNonEnum();
      } else {
        this.s.emitSetPropAndPop();
      }
    }
  }

  private emitPrototypeMethods(stmt: IRClassDecl, className: string): void {
    if (stmt.methods.length === 0) return;

    this.s.w.emit(`ldsfld ${JSV} ${sanitizeName(className)}::${sanitizeName(stmt.name)}`);
    this.s.w.emit(`ldstr "prototype"`);
    this.s.w.emit(`call ${JSV} ${JSV}::GetProp(${JSV}, string)`);

    // Separate prototype accessors from normal methods
    const { normalMethods: protoNormal, accessors: protoAccessors } = this.separateAccessors(stmt.methods);

    for (const method of protoNormal) {
      const safeName = method.name.replace(/[^a-zA-Z0-9_]/g, '_');
      const protoLambda = `$proto_${stmt.name}_${safeName}_${this.s.functionCounter++}`;
      const methodBody = stmt.superClass && stmt.superClass.kind === "Identifier"
        ? rewriteSuperCalls(method.body, stmt.superClass.name) : method.body;
      this.s.pendingFunctions.push({
        name: protoLambda,
        decl: {
          kind: "FunctionDecl", name: protoLambda, params: method.params, body: methodBody,
          isArrow: false, isGenerator: method.isGenerator ?? false, isAsync: method.isAsync ?? false,
          closureCaptures: [], strategy: DYNAMIC,
        }
      });

      this.s.w.emit(`dup`);
      if (method.isComputed && method.computedKey) {
        this.s.expressions.emit(method.computedKey);
      } else {
        this.s.w.emit(`ldstr "${escapeILString(method.name)}"`);
      }
      this.s.w.emit(`ldnull`);
      this.s.w.emit(`ldftn ${JSV} ${sanitizeName(className)}::${sanitizeName(protoLambda)}(${JSV}, ${JSV}[])`);
      this.s.w.emit(`newobj instance void ${FUNC3}::.ctor(object, native int)`);
      this.s.w.emit(`ldstr "${escapeILString(method.name)}"`);
      this.s.w.emit(`ldc.i4 ${expectedArgumentCount(method.params)}`);
      this.s.emitNewJSFunctionFromStack();
      this.s.emitWrapObject();
      if (method.isComputed && method.computedKey) {
        this.s.emitSetPropNonEnumJSV();
      } else {
        this.s.emitSetPropNonEnum();
      }
    }

    // Prototype accessor properties
    for (const [name, acc] of protoAccessors) {
      const isComputedAcc = !!(acc.getter?.isComputed || acc.setter?.isComputed);
      const computedKey = acc.getter?.computedKey || acc.setter?.computedKey;

      // Load prototype for DefineAccessor
      this.s.w.emit(`ldsfld ${JSV} ${sanitizeName(className)}::${sanitizeName(stmt.name)}`);
      this.s.w.emit(`ldstr "prototype"`);
      this.s.w.emit(`call ${JSV} ${JSV}::GetProp(${JSV}, string)`);
      if (isComputedAcc && computedKey) {
        this.s.expressions.emit(computedKey);
      } else {
        this.s.w.emit(`ldstr "${escapeILString(name)}"`);
      }

      for (const type of ["getter", "setter"] as const) {
        const accMethod = acc[type];
        if (accMethod) {
          const lambdaName = `$proto_${stmt.name}_${type === "getter" ? "get" : "set"}_${name.replace(/[^a-zA-Z0-9_]/g, '_')}_${this.s.functionCounter++}`;
          this.s.pendingFunctions.push({
            name: lambdaName,
            decl: {
              kind: "FunctionDecl", name: lambdaName, params: accMethod.params, body: accMethod.body,
              isArrow: false, isGenerator: false, isAsync: false, closureCaptures: [], strategy: DYNAMIC,
            }
          });
          this.s.w.emit(`ldnull`);
          this.s.w.emit(`ldftn ${JSV} ${sanitizeName(className)}::${sanitizeName(lambdaName)}(${JSV}, ${JSV}[])`);
          this.s.w.emit(`newobj instance void ${FUNC3}::.ctor(object, native int)`);
          this.s.w.emit(`ldstr "${type === "getter" ? "get" : "set"} ${escapeILString(name)}"`);
          this.s.w.emit(`ldc.i4.${type === "getter" ? "0" : "1"}`);
          this.s.emitNewJSFunctionFromStack();
          this.s.emitWrapObject();
        } else {
          this.s.emitLoadUndefined();
        }
      }

      if (isComputedAcc && computedKey) {
        this.s.w.emit(`call void ${JSRT}::DefineAccessorJSV(${JSV}, ${JSV}, ${JSV}, ${JSV})`);
      } else {
        this.s.w.emit(`call void ${JSRT}::DefineAccessor(${JSV}, string, ${JSV}, ${JSV})`);
      }
    }
    this.s.w.emit(`pop`);
  }

  private emitDecorators(stmt: IRClassDecl, className: string): void {
    if (!stmt.decorators || stmt.decorators.length === 0) return;

    for (const dec of stmt.decorators) {
      this.s.emitLoadUndefined();
      this.s.expressions.emit(dec);

      this.s.w.emit(`ldc.i4.2`);
      this.s.emitNewJSValueArray();
      this.s.w.emit(`dup`);
      this.s.w.emit(`ldc.i4.0`);
      this.s.w.emit(`ldsfld ${JSV} ${sanitizeName(className)}::${sanitizeName(stmt.name)}`);
      this.s.w.emit(`stelem ${JSV}`);
      this.s.w.emit(`dup`);
      this.s.w.emit(`ldc.i4.1`);

      this.s.emitCreateObject();
      this.s.w.emit(`dup`);
      this.s.emitWrapObject();
      this.s.w.emit(`ldstr "kind"`);
      this.s.w.emit(`ldstr "class"`);
      this.s.w.emit(`call ${JSV} ${JSV}::FromString(string)`);
      this.s.emitSetPropAndPop();
      this.s.w.emit(`dup`);
      this.s.emitWrapObject();
      this.s.w.emit(`ldstr "name"`);
      this.s.w.emit(`ldstr "${escapeILString(stmt.name)}"`);
      this.s.w.emit(`call ${JSV} ${JSV}::FromString(string)`);
      this.s.emitSetPropAndPop();
      this.s.emitWrapObject();

      this.s.w.emit(`stelem ${JSV}`);

      const tmpArgs = "$dec_args_" + this.s.w.newLabel("");
      const tmpFunc = "$dec_func_" + this.s.w.newLabel("");
      const tmpThis = "$dec_this_" + this.s.w.newLabel("");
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

      const skipReplace = this.s.w.newLabel("SKIP_DEC");
      const endDec = this.s.w.newLabel("END_DEC");
      this.s.w.emit(`dup`);
      this.s.w.emit(`call bool ${JSV}::get_IsNullOrUndefined(${JSV})`);
      this.s.w.emit(`brtrue ${skipReplace}`);
      this.s.w.emit(`stsfld ${JSV} ${sanitizeName(className)}::${sanitizeName(stmt.name)}`);
      this.s.w.emit(`br ${endDec}`);
      this.s.w.emit(`${skipReplace}:`);
      this.s.w.emit(`pop`);
      this.s.w.emit(`${endDec}:`);
    }
  }

  private separateAccessors(methods: any[]): { normalMethods: any[]; accessors: Map<string, { getter?: any; setter?: any }> } {
    const accessors = new Map<string, { getter?: any; setter?: any }>();
    const normalMethods: any[] = [];
    for (const sm of methods) {
      if (sm.name.startsWith("$getter$") || sm.name.startsWith("$setter$")) {
        const isGetter = sm.name.startsWith("$getter$");
        const realName = sm.name.slice(8);
        if (!accessors.has(realName)) accessors.set(realName, {});
        if (isGetter) accessors.get(realName)!.getter = sm;
        else accessors.get(realName)!.setter = sm;
      } else {
        normalMethods.push(sm);
      }
    }
    return { normalMethods, accessors };
  }
}
