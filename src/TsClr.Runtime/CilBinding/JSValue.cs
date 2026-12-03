using System.Diagnostics.CodeAnalysis;
using System.Runtime.CompilerServices;
using TsClr.Runtime.Async;

namespace TsClr.Runtime.CilBinding;

/// <summary>
/// JavaScript value — discriminated union struct.
/// Holds numbers and booleans inline (zero heap allocation).
/// Reference types (JSObject, string, JSSymbol, JSBigInt) stored as object references.
///
/// CIL emitter uses the static methods (GetProp, SetProp, CallFunc, etc.)
/// which take JSValue by value — no ldloca needed.
/// C# runtime code uses the instance methods which delegate to the static versions.
/// </summary>
public readonly struct JSValue : IEquatable<JSValue>
{
    // === Layout: 16 bytes (8 + 8) — JIT-friendly size ===
    // Numbers are boxed as Double objects in _ref to keep the struct at 16 bytes.
    // This trades a small boxing cost for correct JIT codegen with the .NET runtime.
    public readonly JSType Type;
    private readonly object? _ref;    // JSObject, string, JSSymbol, JSBigInt, or boxed Double for numbers

    public static readonly JSValue Undefined = default; // Type=0 (Undefined)
    public static readonly JSValue Null = new(JSType.Null);
    public static readonly JSValue True = new(JSType.Boolean, (object)(double)1.0);
    public static readonly JSValue False = new(JSType.Boolean, (object)(double)0.0);

    /// <summary>Sentinel for temporal dead zone (let/const before initialization)</summary>
    private static readonly object TDZ_SENTINEL = new object();
    public static readonly JSValue TDZ = new(JSType.Undefined, TDZ_SENTINEL);
    public bool IsTDZ => Type == JSType.Undefined && _ref == TDZ_SENTINEL;

    /// <summary>Check if value is in TDZ; if so, throw ReferenceError</summary>
    public static JSValue CheckTDZ(JSValue value, string name)
    {
        if (value.Type == JSType.Undefined && value._ref == TDZ_SENTINEL)
            throw new JSReferenceError($"Cannot access '{name}' before initialization");
        return value;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private JSValue(JSType type, object? @ref = null)
    {
        Type = type;
        _ref = @ref;
    }

    // === Factory methods ===
    // Number caching: small integers avoid boxing
    private const int CacheMin = -128;
    private const int CacheMax = 1000;
    private static readonly object[] NumCache;
    
    static JSValue()
    {
        NumCache = new object[CacheMax - CacheMin + 1];
        for (var i = CacheMin; i <= CacheMax; i++)
        {
            NumCache[i - CacheMin] = (double)i;
        }
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static JSValue FromDouble(double d)
    {
        // Skip cache for -0 to preserve sign
        if (d is >= CacheMin and <= CacheMax && !(d == 0 && double.IsNegative(d)))
        {
            var i = (int)d;
            if (i == d)
            {
                return new(JSType.Number, NumCache[i - CacheMin]);
            }
        }
        return new(JSType.Number, (object)d);
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static JSValue FromBool(bool b) => b ? True : False;

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static JSValue FromString(string s) => new(JSType.String, s);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static JSValue FromObject(JSObject? obj)
    {
        // Auto-install prototype for [JSExport] JSObject subclasses
        // so that C# methods are accessible from JS without manual DefineMethod
        if (obj is { Prototype: null })
        {
            var type = obj.GetType();
            if (type != typeof(JSObject) && type != typeof(JSArray)
                && type != typeof(JSFunction) && type != typeof(JSNativeFunction))
            {
                JSBindingRegistry.TryInstallPrototype(obj);
            }
        }
        
        return new(JSType.Object, obj);
    }

    public static JSValue FromSymbol(JSSymbol sym) => new(JSType.Symbol, sym);
    public static JSValue FromBigInt(JSBigInt bi) => new(JSType.BigInt, bi);
    public static implicit operator JSValue(JSObject obj) => FromObject(obj);
    public static implicit operator JSValue(double d) => FromDouble(d);
    public static implicit operator JSValue(bool b) => FromBool(b);
    public static implicit operator JSValue(string s) => FromString(s);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public double AsNumber() => (double)_ref!;

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public string AsString() => (string)_ref!;

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public JSObject AsObject() => (JSObject)_ref!;

    public JSSymbol AsSymbol() => (JSSymbol)_ref!;
    public JSBigInt AsBigInt() => (JSBigInt)_ref!;

    public bool IsNullOrUndefined
    {
        [MethodImpl(MethodImplOptions.AggressiveInlining)]
        get => Type is JSType.Undefined or JSType.Null;
    }

    /// <summary>Static helper for CIL emitter — avoids ldloca for struct instance property.</summary>
    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    [SuppressMessage("ReSharper", "UnusedMember.Global", Justification = "Used by CIL emitter")]
    public static bool get_IsNullOrUndefined(JSValue self) => self.Type is JSType.Undefined or JSType.Null;

    public bool IsCallable
    {
        [MethodImpl(MethodImplOptions.AggressiveInlining)]
        get => Type == JSType.Object && _ref is JSFunction;
    }

    public bool IsNumber { [MethodImpl(MethodImplOptions.AggressiveInlining)] get => Type == JSType.Number; }
    public bool IsString { [MethodImpl(MethodImplOptions.AggressiveInlining)] get => Type == JSType.String; }
    public bool IsBoolean { [MethodImpl(MethodImplOptions.AggressiveInlining)] get => Type == JSType.Boolean; }
    public bool IsObject { [MethodImpl(MethodImplOptions.AggressiveInlining)] get => Type == JSType.Object; }
    public bool IsSymbol { [MethodImpl(MethodImplOptions.AggressiveInlining)] get => Type == JSType.Symbol; }
    public bool IsUndefined { [MethodImpl(MethodImplOptions.AggressiveInlining)] get => Type == JSType.Undefined; }
    public bool IsNull { [MethodImpl(MethodImplOptions.AggressiveInlining)] get => Type == JSType.Null; }

    // Object subtype check + cast — generic over any JSObject subclass
    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public bool Is<T>() where T : JSObject => Type == JSType.Object && _ref is T;

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public T? As<T>() where T : JSObject => _ref as T;

    public bool IsArray { [MethodImpl(MethodImplOptions.AggressiveInlining)] get => Is<JSArray>(); }
    public bool IsFunction { [MethodImpl(MethodImplOptions.AggressiveInlining)] get => Is<JSFunction>(); }
    public bool IsRegExp { [MethodImpl(MethodImplOptions.AggressiveInlining)] get => Is<JSRegExp>(); }
    public bool IsPromise { [MethodImpl(MethodImplOptions.AggressiveInlining)] get => Is<JSPromise>(); }

    public JSArray? AsArray() => As<JSArray>();
    public JSFunction? AsFunction() => As<JSFunction>();
    public JSRegExp? AsRegExp() => As<JSRegExp>();
    public JSPromise? AsPromise() => As<JSPromise>();

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public bool ToBoolean() => ToBool(this);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public double ToNumber() => ToNum(this);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public string ToStringJS() => ToStr(this);

    public JSValue ToPrimitive(string hint = "default") => ToPrim(this, hint);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public JSValue TsClrGet(JSValue propertyKey) => GetPropJSV(this, propertyKey);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public JSValue TsClrGet(string propertyKey) => GetProp(this, propertyKey);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public bool TsClrSet(JSValue propertyKey, JSValue value) => SetPropJSV(this, propertyKey, value);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    [SuppressMessage("ReSharper", "UnusedMember.Global", Justification = "Used by CIL emitter")]
    public bool TsClrSet(string propertyKey, JSValue value) => SetProp(this, propertyKey, value);

    public bool TsClrHas(JSValue propertyKey) => HasPropJSV(this, propertyKey);
    public bool TsClrHas(string propertyKey) => HasPropStr(this, propertyKey);
    public bool TsClrDelete(JSValue propertyKey) => DeleteProp(this, propertyKey);

    public bool TsClrSet(string key, string value) => SetProp(this, key, FromString(value));
    public bool TsClrSet(string key, double value) => SetProp(this, key, FromDouble(value));
    public bool TsClrSet(string key, bool value) => SetProp(this, key, FromBool(value));
    public bool TsClrDelete(string key) => DeleteProp(this, FromString(key));

    public JSValue Call(JSValue thisArg, JSValue[] args) => CallFunc(this, thisArg, args);
    public JSValue Call(JSValue thisArg) => CallFunc0(this, thisArg);
    public JSValue Call(JSValue thisArg, JSValue arg0) => CallFunc1(this, thisArg, arg0);
    public JSValue Call(JSValue thisArg, JSValue arg0, JSValue arg1) => CallFunc2(this, thisArg, arg0, arg1);
    public JSValue Call(JSValue thisArg, JSValue arg0, JSValue arg1, JSValue arg2) => CallFunc3(this, thisArg, arg0, arg1, arg2);
    public JSValue Call(JSValue thisArg, JSValue arg0, JSValue arg1, JSValue arg2, JSValue arg3) => CallFunc4(this, thisArg, arg0, arg1, arg2, arg3);
    public JSValue Call(JSValue thisArg, JSValue arg0, JSValue arg1, JSValue arg2, JSValue arg3, JSValue arg4) => CallFunc5(this, thisArg, arg0, arg1, arg2, arg3, arg4);
    public JSValue Call(JSValue thisArg, JSValue arg0, JSValue arg1, JSValue arg2, JSValue arg3, JSValue arg4, JSValue arg5) => CallFunc6(this, thisArg, arg0, arg1, arg2, arg3, arg4, arg5);
    public JSValue Construct(JSValue[] args, JSValue? newTarget = null) => ConstructFunc(this, args, newTarget ?? Undefined);

    // ====================================================================
    // STATIC METHODS — These are what the CIL emitter calls directly.
    // JSValue is passed by value as the first parameter.
    // ====================================================================

    public static bool ToBool(JSValue self) => self.Type switch
    {
        JSType.Undefined => false,
        JSType.Null => false,
        JSType.Boolean => (double)self._ref! != 0,
        JSType.Number => (double)self._ref! != 0 && !double.IsNaN((double)self._ref!),
        JSType.String => ((string)self._ref!).Length > 0,
        JSType.Symbol => true,
        JSType.BigInt => ((JSBigInt)self._ref!).ToBoolean(),
        JSType.Object => true,
        _ => false
    };

    public static double ToNum(JSValue self) => self.Type switch
    {
        JSType.Undefined => double.NaN,
        JSType.Null => 0,
        JSType.Boolean => (double)self._ref!,
        JSType.Number => (double)self._ref!,
        JSType.String => ParseNumber((string)self._ref!),
        JSType.Symbol => throw new JSTypeError("Cannot convert a Symbol value to a number"),
        JSType.BigInt => throw new JSTypeError("Cannot convert a BigInt value to a number"),
        JSType.Object => ToPrim(self, "number").ToNumber(),
        _ => double.NaN
    };

    public static string ToStr(JSValue self) => self.Type switch
    {
        JSType.Undefined => "undefined",
        JSType.Null => "null",
        JSType.Boolean => (double)self._ref! != 0 ? "true" : "false",
        JSType.Number => FormatNumber((double)self._ref!),
        JSType.String => (string)self._ref!,
        JSType.Symbol => ((JSSymbol)self._ref!).ToStringJS(),
        JSType.BigInt => ((JSBigInt)self._ref!).ToStringJS(),
        JSType.Object => ((JSObject)self._ref!).ToStringJS(),
        _ => "undefined"
    };

    public static JSValue ToPrim(JSValue self, string hint = "default")
    {
        if (self.Type != JSType.Object) return self;
        return ((JSObject)self._ref!).ToPrimitive(hint);
    }

    // === Property access (static methods for CIL emitter) ===

    public static JSValue GetProp(JSValue self, string key) => self.Type switch
    {
        JSType.Object => ((JSObject)self._ref!).TsClrGet(key),
        JSType.String => GetStringProp((string)self._ref!, key),
        JSType.Number => GetNumberProp((double)self._ref!, key),
        JSType.Boolean => GetBooleanProp((double)self._ref!, key),
        JSType.Symbol => GetSymbolProp((JSSymbol)self._ref!, key),
        JSType.Undefined => throw new JSTypeError($"Cannot read properties of undefined (reading '{key}')"),
        JSType.Null => throw new JSTypeError($"Cannot read properties of null (reading '{key}')"),
        _ => Undefined
    };

    /// <summary>
    /// Inline-cached property access. The CIL emitter generates a static InlineCache field
    /// per access site and calls this instead of GetProp for hot paths.
    /// </summary>
    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static JSValue GetPropCached(JSValue self, string key, InlineCache cache)
    {
        if (self.Type == JSType.Object)
        {
            var obj = (JSObject)self._ref!;
            if (cache.TryGet(obj, key, out var value))
                return value;
            // Cache miss on own properties — fall through to full lookup (includes prototype chain)
            return obj.TsClrGet(key);
        }
        return GetProp(self, key);
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    public static JSValue GetPropJSV(JSValue self, JSValue key) => self.Type switch
    {
        JSType.Object => ((JSObject)self._ref!).TsClrGet(key),
        JSType.String => GetStringProp((string)self._ref!,
                key.Type == JSType.Symbol ? "@@sym:" + ((JSSymbol)key._ref!).SymbolId : key.ToStringJS()),
        JSType.Number => GetNumberProp((double)self._ref!, key.ToStringJS()),
        JSType.Boolean => GetBooleanProp((double)self._ref!, key.ToStringJS()),
        JSType.Undefined => throw new JSTypeError($"Cannot read properties of undefined (reading '{SafeKeyString(key)}')"),
        JSType.Null => throw new JSTypeError($"Cannot read properties of null (reading '{SafeKeyString(key)}')"),
        _ => Undefined
    };

    public static bool SetProp(JSValue self, string key, JSValue value)
    {
        if (self.Type == JSType.Object) return ((JSObject)self._ref!).TsClrSet(key, value);
        // Setting property on null/undefined always throws TypeError (ES §6.2.4.5 PutValue step 5a)
        if (self.Type == JSType.Null || self.Type == JSType.Undefined)
            throw new JSTypeError($"Cannot set properties of {(self.Type == JSType.Null ? "null" : "undefined")} (setting '{key}')");
        return false; // Silently fail for primitives (string, number, etc.)
    }

    /// <summary>Strict mode SetProp — throws TypeError if assignment fails</summary>
    public static bool SetPropStrict(JSValue self, string key, JSValue value)
    {
        if (self.Type == JSType.Object)
        {
            var result = ((JSObject)self._ref!).TsClrSet(key, value);
            if (!result) throw new JSTypeError($"Cannot assign to read only property '{key}' of object");
            return true;
        }
        throw new JSTypeError("Cannot set property on non-object");
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    public static bool SetPropJSV(JSValue self, JSValue key, JSValue value)
    {
        if (self is { Type: JSType.Object, _ref: JSObject obj }) return obj.TsClrSet(key, value);
        if (self.Type == JSType.Null || self.Type == JSType.Undefined)
            throw new JSTypeError($"Cannot set properties of {(self.Type == JSType.Null ? "null" : "undefined")}");
        return false;
    }

    /// <summary>Strict mode SetPropJSV — throws TypeError on failure.</summary>
    public static bool SetPropJSVStrict(JSValue self, JSValue key, JSValue value)
    {
        if (self is { Type: JSType.Object, _ref: JSObject obj })
        {
            var result = obj.TsClrSet(key, value);
            if (!result) throw new JSTypeError($"Cannot assign to read only property '{key.ToStringJS()}' of object");
            return result;
        }
        throw new JSTypeError("Cannot set property on non-object");
    }

    /// <summary>Set a property as non-enumerable (for class prototype methods per ES spec)</summary>
    [SuppressMessage("ReSharper", "UnusedMember.Global", Justification = "Used by CIL emitter")]
    public static void SetPropNonEnum(JSValue self, string key, JSValue value)
    {
        if (self is { Type: JSType.Object, _ref: JSObject obj })
        {
            obj.DefineOwnProperty(key,
                PropertyDescriptor.Data(value, writable: true, enumerable: false, configurable: true));
        }
    }

    /// <summary>Set a property as non-enumerable using a JSValue key (for computed class methods)</summary>
    public static void SetPropNonEnumJSV(JSValue self, JSValue key, JSValue value)
        => SetPropNonEnum(self, JSObject.ToPropertyKey(key), value);


    public static bool HasPropStr(JSValue self, string key)
    {
        if (self.Type == JSType.Object)
        {
            return ((JSObject)self._ref!).TsClrHas(key);
        }
        if (self.Type == JSType.String)
        {
            var str = (string)self._ref!;
            if (key == "length") return true;
            if (int.TryParse(key, out var idx) && idx >= 0 && idx < str.Length) return true;
        }
        return false;
    }

    public static bool HasPropJSV(JSValue self, JSValue key)
    {
        if (self is { Type: JSType.Object, _ref: JSObject obj })
        {
            return obj.TsClrHas(key);
        }
        return HasPropStr(self, key.ToStringJS());
    }

    public static bool DeleteProp(JSValue self, JSValue key)
    {
        if (self.Type == JSType.Undefined || self.Type == JSType.Null)
            throw new JSTypeError($"Cannot convert undefined or null to object");
        if (self.Type == JSType.Object)
        {
            return ((JSObject)self._ref!).TsClrDelete(key);
        }
        return true;
    }

    /// <summary>Strict mode delete — throws TypeError if property is non-configurable.</summary>
    public static bool DeletePropStrict(JSValue self, JSValue key)
    {
        if (self.Type == JSType.Undefined || self.Type == JSType.Null)
            throw new JSTypeError($"Cannot convert undefined or null to object");
        if (self.Type == JSType.Object)
        {
            var result = ((JSObject)self._ref!).TsClrDelete(key);
            if (!result)
                throw new JSTypeError($"Cannot delete property '{key.ToStringJS()}' of {self.ToStringJS()}");
            return result;
        }
        return true;
    }

    /// <summary>
    /// Fast element access by integer index. Used by CIL emitter for arr[i] when index is numeric.
    /// Avoids JSValue struct copies and type dispatch overhead.
    /// </summary>
    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    [SuppressMessage("ReSharper", "UnusedMember.Global", Justification = "Used by CIL emitter")]
    public static JSValue GetElement(JSValue arr, int index)
    {
        if (arr.Type == JSType.Object)
        {
            if (arr._ref is JSArray jsArr)
                return jsArr.GetIndex(index);
            // Fallback for non-array objects (e.g. TypedArrays)
            return ((JSObject)arr._ref!).TsClrGet(index.ToString());
        }
        return Undefined;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    [SuppressMessage("ReSharper", "UnusedMember.Global", Justification = "Used by CIL emitter")]
    public static void SetElement(JSValue arr, int index, JSValue value)
    {
        if (arr.Type == JSType.Object)
        {
            if (arr._ref is JSArray jsArr)
                jsArr.SetIndex(index, value);
            else
                ((JSObject)arr._ref!).TsClrSet(index.ToString(), value);
        }
    }

    // === Call (static methods for CIL emitter) ===

    public static JSValue CallFunc(JSValue func, JSValue thisArg, JSValue[] args)
    {
        if (func is { Type: JSType.Object, _ref: JSFunction fn })
            return fn.Call(thisArg, args);
        throw new JSTypeError($"{ToStr(func)} is not a function");
    }

    public static JSValue CallFunc0(JSValue func, JSValue thisArg)
    {
        if (func is { Type: JSType.Object, _ref: JSFunction fn })
            return fn.Call(thisArg);
        throw new JSTypeError($"{ToStr(func)} is not a function");
    }

    public static JSValue CallFunc1(JSValue func, JSValue thisArg, JSValue arg0)
    {
        if (func is { Type: JSType.Object, _ref: JSFunction fn })
            return fn.Call(thisArg, arg0);
        throw new JSTypeError($"{ToStr(func)} is not a function");
    }

    public static JSValue CallFunc2(JSValue func, JSValue thisArg, JSValue arg0, JSValue arg1)
    {
        if (func is { Type: JSType.Object, _ref: JSFunction fn })
            return fn.Call(thisArg, arg0, arg1);
        throw new JSTypeError($"{ToStr(func)} is not a function");
    }

    public static JSValue CallFunc3(JSValue func, JSValue thisArg, JSValue arg0, JSValue arg1, JSValue arg2)
    {
        if (func is { Type: JSType.Object, _ref: JSFunction fn })
            return fn.Call(thisArg, arg0, arg1, arg2);
        throw new JSTypeError($"{ToStr(func)} is not a function");
    }

    public static JSValue CallFunc4(JSValue func, JSValue thisArg, JSValue a0, JSValue a1, JSValue a2, JSValue a3)
    {
        if (func is { Type: JSType.Object, _ref: JSFunction fn })
            return fn.Call(thisArg, a0, a1, a2, a3);
        throw new JSTypeError($"{ToStr(func)} is not a function");
    }

    public static JSValue CallFunc5(JSValue func, JSValue thisArg, JSValue a0, JSValue a1, JSValue a2, JSValue a3, JSValue a4)
    {
        if (func is { Type: JSType.Object, _ref: JSFunction fn })
            return fn.Call(thisArg, a0, a1, a2, a3, a4);
        throw new JSTypeError($"{ToStr(func)} is not a function");
    }

    public static JSValue CallFunc6(JSValue func, JSValue thisArg, JSValue a0, JSValue a1, JSValue a2, JSValue a3, JSValue a4, JSValue a5)
    {
        if (func is { Type: JSType.Object, _ref: JSFunction fn })
            return fn.Call(thisArg, a0, a1, a2, a3, a4, a5);
        throw new JSTypeError($"{ToStr(func)} is not a function");
    }

    public static JSValue ConstructFunc(JSValue func, JSValue[] args, JSValue newTarget)
    {
        if (func is { Type: JSType.Object, _ref: JSFunction fn })
            return fn.Construct(args, newTarget.IsNullOrUndefined ? func : newTarget);
        throw new JSTypeError($"{ToStr(func)} is not a constructor");
    }

    [SuppressMessage("ReSharper", "UnusedMember.Global", Justification = "Used by CIL emitter")]
    public static JSValue ConstructFunc(JSValue func, JSValue[] args) => ConstructFunc(func, args, Undefined);

    // === Helpers ===

    private static double ParseNumber(string s)
    {
        var trimmed = s.Trim();
        if (trimmed.Length == 0)
        {
            return 0;
        }

        return double.TryParse(trimmed, System.Globalization.NumberStyles.Float,
            System.Globalization.CultureInfo.InvariantCulture, out var result)
            ? result
            : double.NaN;
    }

    private static string FormatNumber(double value)
    {
        if (double.IsNaN(value)) return "NaN";
        if (double.IsPositiveInfinity(value)) return "Infinity";
        if (double.IsNegativeInfinity(value)) return "-Infinity";
        if (value == 0) return double.IsNegative(value) ? "0" : "0";

        // ES Number::toString(10) — use exponential only for |value| >= 1e21 or when
        // the "R" representation already uses 'E' for very small numbers AND the
        // exponent < -6 (JS keeps 0.000001 as "0.000001" but 0.0000001 as "1e-7").
        var abs = Math.Abs(value);

        // Integer check — if the value is an integer that fits in a long, emit without decimal point
        if (abs < 1e15 && value == Math.Truncate(value))
        {
            return ((long)value).ToString();
        }

        // Use "R" (round-trip) to get full precision
        var s = value.ToString("R", System.Globalization.CultureInfo.InvariantCulture);

        if (s.Contains('E') || s.Contains('e'))
        {
            // Parse the exponent to decide JS formatting
            var eIdx = s.IndexOfAny(['E', 'e']);
            var mantissa = s.Substring(0, eIdx);
            var exponent = int.Parse(s.Substring(eIdx + 1));

            if (exponent >= 0 && exponent < 21)
            {
                // Expand positive exponent: e.g. 1E+20 → "100000000000000000000"
                return ExpandPositiveExponent(mantissa, exponent, value < 0);
            }
            if (exponent < 0 && exponent >= -6)
            {
                // Expand small negative exponent: e.g. 1E-06 → "0.000001"
                return ExpandNegativeExponent(mantissa, exponent, value < 0);
            }
            // True exponential notation for JS (very large or very small)
            // Format: {significand}e{+/-}{exponent}
            return FormatJSExponential(mantissa, exponent, value < 0);
        }

        return s;
    }

    private static string ExpandPositiveExponent(string mantissa, int exponent, bool negative)
    {
        var sign = negative ? "-" : "";
        var m = mantissa.TrimStart('-');
        var dotIdx = m.IndexOf('.');
        string digits;
        int currentDecimalDigits;
        if (dotIdx >= 0)
        {
            digits = m.Remove(dotIdx, 1);
            currentDecimalDigits = m.Length - dotIdx - 1;
        }
        else
        {
            digits = m;
            currentDecimalDigits = 0;
        }
        var shift = exponent - currentDecimalDigits;
        if (shift > 0)
            digits = digits + new string('0', shift);
        else if (shift < 0)
            digits = digits.Insert(digits.Length + shift, ".");
        return sign + digits;
    }

    private static string ExpandNegativeExponent(string mantissa, int exponent, bool negative)
    {
        var sign = negative ? "-" : "";
        var m = mantissa.TrimStart('-');
        var dotIdx = m.IndexOf('.');
        string digits;
        if (dotIdx >= 0)
            digits = m.Remove(dotIdx, 1);
        else
            digits = m;
        // Number of zeros after decimal point before first significant digit
        var zerosNeeded = -exponent - 1;
        return sign + "0." + new string('0', zerosNeeded) + digits;
    }

    private static string FormatJSExponential(string mantissa, int exponent, bool negative)
    {
        var sign = negative ? "-" : "";
        var m = mantissa.TrimStart('-');
        // Normalize mantissa to have exactly one digit before decimal
        var dotIdx = m.IndexOf('.');
        string significand;
        if (dotIdx >= 0)
        {
            significand = m;
            // Remove trailing zeros from significand
            significand = significand.TrimEnd('0').TrimEnd('.');
            if (!significand.Contains('.'))
                significand = significand; // single digit
        }
        else
        {
            significand = m;
        }
        var expSign = exponent >= 0 ? "+" : "-";
        return $"{sign}{significand}e{expSign}{Math.Abs(exponent)}";
    }

    /// <summary>
    /// Safely convert a key JSValue to string for error messages.
    /// Per ES spec, TypeError for null/undefined property access must be thrown
    /// before the property key is coerced to string (which could itself throw).
    /// </summary>
    private static string SafeKeyString(JSValue key)
    {
        try { return key.ToStringJS(); }
        catch { return "?"; }
    }

    private static JSValue GetStringProp(string str, string key)
    {
        if (key == "length")
        {
            return FromDouble(str.Length);
        }
        if (int.TryParse(key, out var index) && index >= 0 && index < str.Length)
        {
            return FromString(str[index].ToString());
        }
        var realm = Environment.Realm.Current;
        var protoMethod = realm.StringPrototype.TsClrGet(key);
        if (protoMethod is { IsNullOrUndefined: false, IsCallable: true })
        {
            var thisStr = FromString(str);
            return FromObject(new JSFunction((_, args) => protoMethod.Call(thisStr, args),
                key, protoMethod is { Type: JSType.Object, _ref: JSFunction fn } ? fn.Length : 0));
        }
        return Undefined;
    }

    private static JSValue GetNumberProp(double num, string key)
    {
        var realm = Environment.Realm.Current;
        var protoMethod = realm.NumberPrototype.TsClrGet(key);
        if (protoMethod is { IsNullOrUndefined: false, IsCallable: true })
        {
            var thisNum = FromDouble(num);
            return FromObject(new JSFunction((_, args) => protoMethod.Call(thisNum, args),
                key, protoMethod is { Type: JSType.Object, _ref: JSFunction fn } ? fn.Length : 0));
        }
        return Undefined;
    }

    private static JSValue GetBooleanProp(double numVal, string key)
    {
        if (key == "constructor")
        {
            return Environment.Realm.Current.GlobalObject.TsClrGet("Boolean");
        }
        var realm = Environment.Realm.Current;
        var proto = realm.ObjectPrototype;
        var protoMethod = proto.TsClrGet(key);
        if (protoMethod is { IsNullOrUndefined: false, IsCallable: true })
        {
            var thisBool = FromBool(numVal != 0);
            return FromObject(new JSFunction((_, args) => protoMethod.Call(thisBool, args), key, 0));
        }
        return Undefined;
    }

    private static JSValue GetSymbolProp(JSSymbol sym, string key)
    {
        if (key == "toString")
        {
            var thisSym = FromSymbol(sym);
            return FromObject(new JSFunction((_, __) => FromString(sym.ToStringJS()), "toString", 0));
        }
        if (key == "description")
        {
            return sym.Description != null ? FromString(sym.Description) : Undefined;
        }
        if (key == "valueOf")
        {
            var thisSym = FromSymbol(sym);
            return FromObject(new JSFunction((_, __) => thisSym, "valueOf", 0));
        }
        // Check Object.prototype
        var realm = Environment.Realm.Current;
        var protoMethod = realm.ObjectPrototype.TsClrGet(key);
        if (protoMethod is { IsNullOrUndefined: false, IsCallable: true })
        {
            var thisSym = FromSymbol(sym);
            return FromObject(new JSFunction((_, args) => protoMethod.Call(thisSym, args), key, 0));
        }
        return Undefined;
    }

    // === .NET interop ===
    public override string ToString() => ToStringJS();

    public override bool Equals(object? obj) => obj is JSValue other && Equals(other);

    public bool Equals(JSValue other)
    {
        if (Type != other.Type)
        {
            return false;
        }
        
        return Type switch
        {
            JSType.Undefined => true,
            JSType.Null => true,
            JSType.Boolean or JSType.Number => (double)_ref! == (double)other._ref!,
            JSType.String => (string)_ref! == (string)other._ref!,
            _ => ReferenceEquals(_ref, other._ref)
        };
    }

    public override int GetHashCode() => HashCode.Combine(Type, _ref);
}
