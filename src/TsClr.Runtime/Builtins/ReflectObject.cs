using TsClr.Runtime.CilBinding;

namespace TsClr.Runtime.Builtins;

/// <summary>
/// Reflect object — static methods mirroring Proxy handler traps.
/// </summary>
public class ReflectObject : ICreatePrototype
{
    public static void Register(Environment.Realm realm)
    {
        var reflect = realm.CreateObject();

        reflect.DefineMethod("get", Get, 2);
        reflect.DefineMethod("set", Set, 3);
        reflect.DefineMethod("has", Has, 2);
        reflect.DefineMethod("deleteProperty", DeleteProperty, 2);
        reflect.DefineMethod("apply", Apply, 3);
        reflect.DefineMethod("construct", Construct, 2);
        reflect.DefineMethod("ownKeys", OwnKeys, 1);
        reflect.DefineMethod("getPrototypeOf", GetPrototypeOf, 1);
        reflect.DefineMethod("setPrototypeOf", SetPrototypeOf, 2);
        reflect.DefineMethod("isExtensible", IsExtensible, 1);
        reflect.DefineMethod("preventExtensions", PreventExtensions, 1);
        reflect.DefineMethod("defineProperty", DefineProperty, 3);
        reflect.DefineMethod("getOwnPropertyDescriptor", GetOwnPropertyDescriptor, 2);

        realm.GlobalObject.TsClrSet("Reflect", reflect);
    }

    public static JSValue Get(JSValue _, JSValue[] args)
    {
        var target = args.Length > 0 ? args[0] : JSValue.Undefined;
        var key = args.Length > 1 ? args[1] : JSValue.Undefined;
        return target.TsClrGet(key);
    }

    public static JSValue Set(JSValue _, JSValue[] args)
    {
        var target = args.Length > 0 ? args[0] : JSValue.Undefined;
        var key = args.Length > 1 ? args[1] : JSValue.Undefined;
        var value = args.Length > 2 ? args[2] : JSValue.Undefined;
        return JSValue.FromBool(target.TsClrSet(key, value));
    }

    public static JSValue Has(JSValue _, JSValue[] args)
    {
        var target = args.Length > 0 ? args[0] : JSValue.Undefined;
        var key = args.Length > 1 ? args[1] : JSValue.Undefined;
        return JSValue.FromBool(target.TsClrHas(key));
    }

    public static JSValue DeleteProperty(JSValue _, JSValue[] args)
    {
        var target = args.Length > 0 ? args[0] : JSValue.Undefined;
        var key = args.Length > 1 ? args[1] : JSValue.Undefined;
        return JSValue.FromBool(target.TsClrDelete(key));
    }

    public static JSValue Apply(JSValue _, JSValue[] args)
    {
        var target = args.Length > 0 ? args[0] : JSValue.Undefined;
        var thisArg = args.Length > 1 ? args[1] : JSValue.Undefined;
        var argsList = args.Length > 2 ? FunctionPrototypeSetup.ListFromArrayLike(args[2]) : Array.Empty<JSValue>();
        return target.Call(thisArg, argsList);
    }

    public static JSValue Construct(JSValue _, JSValue[] args)
    {
        var target = args.Length > 0 ? args[0] : JSValue.Undefined;
        var argsList = args.Length > 1 ? FunctionPrototypeSetup.ListFromArrayLike(args[1]) : Array.Empty<JSValue>();
        var newTarget = args.Length > 2 ? args[2] : target;
        return target.Construct(argsList, newTarget);
    }

    public static JSValue OwnKeys(JSValue _, JSValue[] args)
    {
        var realm = Environment.Realm.Current;
        if (args.Length > 0 && args[0].Type == JSType.Object && args[0].AsObject() is JSObject obj)
        {
            var result = realm.CreateArray();
            foreach (var key in obj.OwnPropertyKeys())
                result.Push(new JSString(key));
            return result;
        }
        return realm.CreateArray();
    }

    public static JSValue GetPrototypeOf(JSValue _, JSValue[] args)
    {
        if (args.Length > 0 && args[0].Type == JSType.Object && args[0].AsObject() is JSObject obj)
            return obj.Prototype ?? JSValue.Null;
        return JSValue.Null;
    }

    public static JSValue SetPrototypeOf(JSValue _, JSValue[] args)
    {
        if (args.Length > 0 && args[0].Type == JSType.Object && args[0].AsObject() is JSObject obj)
        {
            obj.Prototype = args.Length > 1 && args[1].Type == JSType.Object ? args[1].AsObject() : null;
            return JSValue.True;
        }
        return JSValue.False;
    }

    public static JSValue IsExtensible(JSValue _, JSValue[] args)
    {
        if (args.Length > 0 && args[0].Type == JSType.Object && args[0].AsObject() is JSObject obj)
            return JSValue.FromBool(obj.Extensible);
        return JSValue.False;
    }

    public static JSValue PreventExtensions(JSValue _, JSValue[] args)
    {
        if (args.Length > 0 && args[0].Type == JSType.Object && args[0].AsObject() is JSObject obj)
            obj.Extensible = false;
        return JSValue.True;
    }

    public static JSValue DefineProperty(JSValue _, JSValue[] args)
    {
        if (args is [{ Type: JSType.Object } _, _, _, ..] && args[0].AsObject() is JSObject obj)
        {
            var key = args[1].ToStringJS();
            // Basic descriptor conversion
            var desc = new PropertyDescriptor();
            if (args[2].Type == JSType.Object && args[2].AsObject() is JSObject descObj)
            {
                var val = descObj.TsClrGet("value");
                if (!val.IsNullOrUndefined) desc.Value = val;
                var writable = descObj.TsClrGet("writable");
                if (!writable.IsNullOrUndefined) desc.Writable = writable.ToBoolean();
                var enumerable = descObj.TsClrGet("enumerable");
                if (!enumerable.IsNullOrUndefined) desc.Enumerable = enumerable.ToBoolean();
                var configurable = descObj.TsClrGet("configurable");
                if (!configurable.IsNullOrUndefined) desc.Configurable = configurable.ToBoolean();
            }
            return JSValue.FromBool(obj.DefineOwnProperty(key, desc));
        }
        return JSValue.False;
    }

    public static JSValue GetOwnPropertyDescriptor(JSValue _, JSValue[] args)
    {
        if (args is [{ Type: JSType.Object } _, _, ..] && args[0].AsObject() is JSObject obj)
        {
            var key = args[1].ToStringJS();
            var desc = obj.GetOwnPropertyDescriptor(key);
            if (desc == null) return JSValue.Undefined;
            var realm = Environment.Realm.Current;
            var result = realm.CreateObject();
            result.TsClrSet("value", desc.Value ?? JSValue.Undefined);
            result.TsClrSet("writable", JSValue.FromBool(desc.Writable));
            result.TsClrSet("enumerable", JSValue.FromBool(desc.Enumerable));
            result.TsClrSet("configurable", JSValue.FromBool(desc.Configurable));
            return result;
        }
        return JSValue.Undefined;
    }
}
