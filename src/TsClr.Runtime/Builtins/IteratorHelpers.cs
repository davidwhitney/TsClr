using TsClr.Runtime.CilBinding;

namespace TsClr.Runtime.Builtins;

/// <summary>
/// Iterator helpers (ES2025).
/// Provides Iterator.from() and prototype methods on iterator objects.
/// </summary>
public class IteratorHelpers : ICreatePrototype
{
    public static void Register(Environment.Realm realm)
    {
        var iteratorProto = new JSObject
        {
            Prototype = realm.ObjectPrototype
        };

        // Lazy methods (return new iterators) — thin adapter lambdas that forward to named static methods

        iteratorProto.DefineMethod("map", (thisArg, args) =>
            MapImpl(realm, iteratorProto, thisArg, args), 1);

        iteratorProto.DefineMethod("filter", (thisArg, args) =>
            FilterImpl(realm, iteratorProto, thisArg, args), 1);

        iteratorProto.DefineMethod("take", (thisArg, args) =>
            TakeImpl(realm, iteratorProto, thisArg, args), 1);

        iteratorProto.DefineMethod("drop", (thisArg, args) =>
            DropImpl(realm, iteratorProto, thisArg, args), 1);

        iteratorProto.DefineMethod("flatMap", (thisArg, args) =>
            FlatMapImpl(realm, iteratorProto, thisArg, args), 1);

        // Eager methods (consume iterator) — method group references, no closure needed

        iteratorProto.DefineMethod("reduce", ReduceImpl, 1);
        iteratorProto.DefineMethod("forEach", ForEachImpl, 1);
        iteratorProto.DefineMethod("some", SomeImpl, 1);
        iteratorProto.DefineMethod("every", EveryImpl, 1);
        iteratorProto.DefineMethod("find", FindImpl, 1);
        iteratorProto.DefineMethod("toArray", ToArrayImpl, 0);

        // Iterator constructor
        var iteratorCtor = new JSFunction(
            (_, args) => JSValue.Undefined,
            (args, _) => JSValue.Undefined,
            "Iterator", 0
        );

        // Iterator.from(value) — wraps an iterable or iterator into an Iterator object
        iteratorCtor.DefineMethod("from", (_, args) =>
            IteratorFromImpl(realm, iteratorProto, args), 1);

        iteratorCtor.TsClrSet("prototype", iteratorProto);
        realm.GlobalObject.TsClrSet("Iterator", iteratorCtor);
    }

    // ── Eager method implementations (no closure needed) ──────────────────

    public static JSValue ReduceImpl(JSValue thisArg, JSValue[] args)
    {
        var reducer = args.Length > 0 ? args[0] : JSValue.Undefined;
        JSValue accumulator;
        if (args.Length > 1)
        {
            accumulator = args[1];
        }
        else
        {
            var first = CallNext(thisArg);
            if (IsDone(first))
                throw new JSTypeError("Reduce of empty iterator with no initial value");
            accumulator = GetValue(first);
        }
        while (true)
        {
            var result = CallNext(thisArg);
            if (IsDone(result)) break;
            accumulator = reducer.Call(JSValue.Undefined, [accumulator, GetValue(result)]);
        }
        return accumulator;
    }

    public static JSValue ForEachImpl(JSValue thisArg, JSValue[] args)
    {
        var fn = args.Length > 0 ? args[0] : JSValue.Undefined;
        while (true)
        {
            var result = CallNext(thisArg);
            if (IsDone(result)) break;
            fn.Call(JSValue.Undefined, [GetValue(result)]);
        }
        return JSValue.Undefined;
    }

    public static JSValue SomeImpl(JSValue thisArg, JSValue[] args)
    {
        var predicate = args.Length > 0 ? args[0] : JSValue.Undefined;
        while (true)
        {
            var result = CallNext(thisArg);
            if (IsDone(result)) return JSValue.False;
            if (predicate.Call(JSValue.Undefined, [GetValue(result)]).ToBoolean())
                return JSValue.True;
        }
    }

    public static JSValue EveryImpl(JSValue thisArg, JSValue[] args)
    {
        var predicate = args.Length > 0 ? args[0] : JSValue.Undefined;
        while (true)
        {
            var result = CallNext(thisArg);
            if (IsDone(result)) return JSValue.True;
            if (!predicate.Call(JSValue.Undefined, [GetValue(result)]).ToBoolean())
                return JSValue.False;
        }
    }

    public static JSValue FindImpl(JSValue thisArg, JSValue[] args)
    {
        var predicate = args.Length > 0 ? args[0] : JSValue.Undefined;
        while (true)
        {
            var result = CallNext(thisArg);
            if (IsDone(result)) return JSValue.Undefined;
            var value = GetValue(result);
            if (predicate.Call(JSValue.Undefined, [value]).ToBoolean())
                return value;
        }
    }

    public static JSValue ToArrayImpl(JSValue thisArg, JSValue[] _)
    {
        var arr = Environment.Realm.Current.CreateArray();
        while (true)
        {
            var result = CallNext(thisArg);
            if (IsDone(result)) break;
            arr.Push(GetValue(result));
        }
        return arr;
    }

    // ── Lazy method implementations (close over realm + iteratorProto) ────

    public static JSValue MapImpl(Environment.Realm realm, JSObject iteratorProto, JSValue thisArg, JSValue[] args)
    {
        var mapFn = args.Length > 0 ? args[0] : JSValue.Undefined;
        return CreateLazyIterator(realm, iteratorProto, () =>
        {
            var result = CallNext(thisArg);
            if (IsDone(result)) return result;
            var value = GetValue(result);
            var mapped = mapFn.Call(JSValue.Undefined, [value]);
            return MakeResult(realm, mapped, false);
        });
    }

    public static JSValue FilterImpl(Environment.Realm realm, JSObject iteratorProto, JSValue thisArg, JSValue[] args)
    {
        var predicate = args.Length > 0 ? args[0] : JSValue.Undefined;
        return CreateLazyIterator(realm, iteratorProto, () =>
        {
            while (true)
            {
                var result = CallNext(thisArg);
                if (IsDone(result)) return result;
                var value = GetValue(result);
                if (predicate.Call(JSValue.Undefined, [value]).ToBoolean())
                    return MakeResult(realm, value, false);
            }
        });
    }

    public static JSValue TakeImpl(Environment.Realm realm, JSObject iteratorProto, JSValue thisArg, JSValue[] args)
    {
        var limit = args.Length > 0 ? (int)args[0].ToNumber() : 0;
        var remaining = limit;
        return CreateLazyIterator(realm, iteratorProto, () =>
        {
            if (remaining <= 0) return MakeResult(realm, JSValue.Undefined, true);
            remaining--;
            return CallNext(thisArg);
        });
    }

    public static JSValue DropImpl(Environment.Realm realm, JSObject iteratorProto, JSValue thisArg, JSValue[] args)
    {
        var count = args.Length > 0 ? (int)args[0].ToNumber() : 0;
        var dropped = 0;
        return CreateLazyIterator(realm, iteratorProto, () =>
        {
            while (dropped < count)
            {
                dropped++;
                var r = CallNext(thisArg);
                if (IsDone(r)) return r;
            }
            return CallNext(thisArg);
        });
    }

    public static JSValue FlatMapImpl(Environment.Realm realm, JSObject iteratorProto, JSValue thisArg, JSValue[] args)
    {
        var mapFn = args.Length > 0 ? args[0] : JSValue.Undefined;
        JSValue? innerIterator = null;
        return CreateLazyIterator(realm, iteratorProto, () =>
        {
            while (true)
            {
                if (innerIterator.HasValue)
                {
                    var innerResult = CallNext(innerIterator.Value);
                    if (!IsDone(innerResult)) return innerResult;
                    innerIterator = null;
                }
                var result = CallNext(thisArg);
                if (IsDone(result)) return result;
                var value = GetValue(result);
                var mapped = mapFn.Call(JSValue.Undefined, [value]);
                // If mapped has a next method, treat as iterator
                if (mapped.Type == JSType.Object && mapped.AsObject() is JSObject mappedObj && mappedObj.TsClrHas("next"))
                {
                    innerIterator = mapped;
                    continue;
                }
                return MakeResult(realm, mapped, false);
            }
        });
    }

    // ── Iterator.from implementation (closes over realm + iteratorProto) ──

    public static JSValue IteratorFromImpl(Environment.Realm realm, JSObject iteratorProto, JSValue[] args)
    {
        if (args.Length == 0) throw new JSTypeError("Iterator.from requires an argument");
        var value = args[0];

        // If it already has a next method, wrap it with our prototype
        if (value.Type == JSType.Object && value.AsObject() is JSObject obj && obj.TsClrHas("next"))
        {
            var wrapper = realm.CreateObject();
            wrapper.Prototype = iteratorProto;
            wrapper.DefineMethod("next", (_, __) => value.TsClrGet("next").Call(value, []));
            return wrapper;
        }

        // If it has Symbol.iterator, get the iterator from it
        var symKey = "@@sym:" + JSSymbol.Iterator.SymbolId;
        if (value.Type == JSType.Object && value.AsObject() is JSObject iterableObj)
        {
            var iteratorMethod = iterableObj.TsClrGet(symKey);
            if (iteratorMethod.IsNullOrUndefined)
            {
                var desc = iterableObj.GetOwnPropertyDescriptor(symKey);
                if (desc is { Value: not null })
                    iteratorMethod = desc.Value.Value;
            }
            if (!iteratorMethod.IsNullOrUndefined)
            {
                var iter = iteratorMethod.Call(value, []);
                var wrapper = realm.CreateObject();
                wrapper.Prototype = iteratorProto;
                wrapper.DefineMethod("next", (_, __) => iter.TsClrGet("next").Call(iter, []));
                return wrapper;
            }
        }

        throw new JSTypeError("Value is not iterable or an iterator");
    }

    /// <summary>
    /// Shared iterator factory for use by Map, Set, and other collection types.
    /// </summary>
    public static JSObject CreateIterator<T>(Environment.Realm realm, List<T> items, Func<T, JSValue> transform)
    {
        var index = 0;
        var iter = realm.CreateObject();
        iter.DefineMethod("next", (_, __) =>
        {
            var result = realm.CreateObject();
            if (index < items.Count)
            {
                result.TsClrSet("value", transform(items[index]));
                result.TsClrSet("done", JSValue.False);
                index++;
            }
            else
            {
                result.TsClrSet("value", JSValue.Undefined);
                result.TsClrSet("done", JSValue.True);
            }
            return result;
        });
        // An iterator is itself iterable, so `for (const x of map.values())` and
        // `it[Symbol.iterator]()` work
        iter.DefineOwnProperty("@@sym:" + JSSymbol.Iterator.SymbolId, PropertyDescriptor.Data(
            new JSNativeFunction((thisArg, _) => thisArg, "[Symbol.iterator]"),
            writable: true, enumerable: false, configurable: true));
        return iter;
    }

    private static JSObject CreateLazyIterator(Environment.Realm realm, JSObject proto, Func<JSValue> nextFn)
    {
        var iter = realm.CreateObject();
        iter.Prototype = proto;
        iter.DefineMethod("next", (_, __) => nextFn());
        // Make it iterable
        var symKey = "@@sym:" + JSSymbol.Iterator.SymbolId;
        iter.DefineOwnProperty(symKey, PropertyDescriptor.Data(
            new JSNativeFunction((thisArg, _) => thisArg), writable: true, enumerable: false, configurable: true));
        return iter;
    }

    private static JSValue CallNext(JSValue iterator)
    {
        var nextFn = iterator.TsClrGet("next");
        return nextFn.Call(iterator, []);
    }

    private static bool IsDone(JSValue result)
    {
        return result.TsClrGet("done").ToBoolean();
    }

    private static JSValue GetValue(JSValue result)
    {
        return result.TsClrGet("value");
    }

    private static JSObject MakeResult(Environment.Realm realm, JSValue value, bool done)
    {
        var result = realm.CreateObject();
        result.TsClrSet("value", value);
        result.TsClrSet("done", JSValue.FromBool(done));
        return result;
    }
}
