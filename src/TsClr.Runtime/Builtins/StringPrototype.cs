using System.Text.RegularExpressions;
using TsClr.Runtime.CilBinding;

namespace TsClr.Runtime.Builtins;

/// <summary>
/// String.prototype methods.
/// Spec reference: 08-standard-library.md §3.3
/// </summary>
public class StringPrototype : ICreatePrototype
{
    public static void Register(Environment.Realm realm)
    {
        var stringCtor = new JSFunction(StringConstructor, (args, _) =>
        {
            var val = args.Length > 0 ? args[0].ToStringJS() : "";
            var obj = new JSObject { Prototype = realm.StringPrototype };
            obj.SetInternalSlot("[[PrimitiveValue]]", (object)JSValue.FromString(val));
            // Set length property like native String wrapper
            obj.TsClrSet("length", (double)val.Length);
            return JSValue.FromObject(obj);
        }, "String", 1);
        stringCtor.TsClrSet("prototype", realm.StringPrototype);
        stringCtor.DefineMethod("fromCharCode", FromCharCode, 1);
        stringCtor.DefineMethod("fromCodePoint", FromCodePoint, 1);
        stringCtor.DefineMethod("raw", Raw, 1);
        realm.GlobalObject.TsClrSet("String", stringCtor);
    }

    [JSIgnore]
    public static JSValue StringConstructor(JSValue thisArg, JSValue[] args)
    {
        return new JSString(args.Length > 0 ? args[0].ToStringJS() : "");
    }

    [JSIgnore]
    public static JSValue FromCharCode(JSValue thisArg, JSValue[] args)
    {
        var chars = new char[args.Length];
        for (var i = 0; i < args.Length; i++)
            chars[i] = (char)(int)args[i].ToNumber();
        return new JSString(new string(chars));
    }

    [JSIgnore]
    public static JSValue Raw(JSValue thisArg, JSValue[] args)
    {
        if (args.Length == 0) return JSString.Empty;
        var template = args[0];
        var raw = template.TsClrGet("raw");
        var rawArr = raw.AsArray();
        if (rawArr == null) return JSString.Empty;
        var sb = new System.Text.StringBuilder();
        for (var i = 0; i < rawArr.ArrayLength; i++)
        {
            sb.Append(rawArr.GetIndex(i).ToStringJS());
            if (i < args.Length - 1)
                sb.Append(args[i + 1].ToStringJS());
        }
        return new JSString(sb.ToString());
    }

    [JSIgnore]
    public static JSValue FromCodePoint(JSValue thisArg, JSValue[] args)
    {
        var sb = new System.Text.StringBuilder();
        foreach (var arg in args)
        {
            var cp = (int)arg.ToNumber();
            sb.Append(char.ConvertFromUtf32(cp));
        }
        return new JSString(sb.ToString());
    }

    public static JSObject Create()
    {
        var proto = new JSObject();
        JSBindingRegistry.InstallPrototypeMethods(proto, typeof(StringPrototype));
        // String.prototype.length is handled by GetStringProp, not the prototype

        // Symbol.iterator — iterates code points, keeping surrogate pairs together
        proto.DefineOwnProperty("@@sym:" + JSSymbol.Iterator.SymbolId, PropertyDescriptor.Data(
            new JSNativeFunction((thisArg, _) =>
            {
                var str = Operations.JSRuntime.RequireObjectCoercible(thisArg).ToStringJS();
                var chars = new List<string>();
                for (var i = 0; i < str.Length; i += chars[^1].Length)
                    chars.Add(str.Substring(i, char.IsSurrogatePair(str, i) ? 2 : 1));
                return IteratorHelpers.CreateIterator(Environment.Realm.Current, chars, c => JSValue.FromString(c));
            }, "[Symbol.iterator]"), writable: true, enumerable: false, configurable: true));

        return proto;
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue CharAt(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var idx = args.Length > 0 ? (int)args[0].ToNumber() : 0;
        if (idx < 0 || idx >= s.Length) return JSString.Empty;
        return new JSString(s[idx].ToString());
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue CharCodeAt(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var idx = args.Length > 0 ? (int)args[0].ToNumber() : 0;
        if (idx < 0 || idx >= s.Length) return JSNumber.NaN;
        return JSNumber.Create(s[idx]);
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue IndexOf(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var search = args.Length > 0 ? args[0].ToStringJS() : "undefined";
        var from = args.Length > 1 ? (int)args[1].ToNumber() : 0;
        return JSNumber.Create(s.IndexOf(search, Math.Max(0, from), StringComparison.Ordinal));
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue LastIndexOf(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var search = args.Length > 0 ? args[0].ToStringJS() : "undefined";
        return JSNumber.Create(s.LastIndexOf(search, StringComparison.Ordinal));
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue Includes(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var search = args.Length > 0 ? args[0].ToStringJS() : "undefined";
        return JSValue.FromBool(s.Contains(search, StringComparison.Ordinal));
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue StartsWith(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var search = args.Length > 0 ? args[0].ToStringJS() : "undefined";
        return JSValue.FromBool(s.StartsWith(search, StringComparison.Ordinal));
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue EndsWith(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var search = args.Length > 0 ? args[0].ToStringJS() : "undefined";
        return JSValue.FromBool(s.EndsWith(search, StringComparison.Ordinal));
    }

    [JSExport(ExpectedArgsLength =2)]
    public static JSValue Slice(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var start = args.Length > 0 ? (int)args[0].ToNumber() : 0;
        if (start < 0) start = Math.Max(s.Length + start, 0);

        int end;
        if (args.Length > 1 && !args[1].IsNullOrUndefined)
        {
            end = (int)args[1].ToNumber();
            if (end < 0) end = Math.Max(s.Length + end, 0);
        }
        else
        {
            end = s.Length;
        }

        if (start >= end || start >= s.Length) return JSString.Empty;
        end = Math.Min(end, s.Length);
        return new JSString(s[start..end]);
    }

    [JSExport(ExpectedArgsLength =2)]
    public static JSValue Substring(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var start = args.Length > 0 ? Math.Max(0, (int)args[0].ToNumber()) : 0;
        var end = args.Length > 1 ? Math.Max(0, (int)args[1].ToNumber()) : s.Length;
        if (start > end) (start, end) = (end, start);
        start = Math.Min(start, s.Length);
        end = Math.Min(end, s.Length);
        return new JSString(s[start..end]);
    }

    public static JSValue ToUpperCase(JSValue thisArg, JSValue[] args)
    {
        return new JSString(thisArg.ToStringJS().ToUpperInvariant());
    }

    public static JSValue ToLowerCase(JSValue thisArg, JSValue[] args)
    {
        return new JSString(thisArg.ToStringJS().ToLowerInvariant());
    }

    public static JSValue Trim(JSValue thisArg, JSValue[] args)
    {
        return new JSString(thisArg.ToStringJS().Trim());
    }

    public static JSValue TrimStart(JSValue thisArg, JSValue[] args)
    {
        return new JSString(thisArg.ToStringJS().TrimStart());
    }

    public static JSValue TrimEnd(JSValue thisArg, JSValue[] args)
    {
        return new JSString(thisArg.ToStringJS().TrimEnd());
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue Repeat(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var count = args.Length > 0 ? (int)args[0].ToNumber() : 0;
        if (count <= 0) return JSString.Empty;
        return new JSString(string.Concat(Enumerable.Repeat(s, count)));
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue Split(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var separator = args.Length > 0 ? args[0].ToStringJS() : "undefined";
        var parts = s.Split(separator);
        var realm = Environment.Realm.Current;
        var arr = realm.CreateArray();
        foreach (var part in parts)
            arr.Push(new JSString(part));
        return arr;
    }

    [JSExport(ExpectedArgsLength =2)]
    public static JSValue Replace(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var searchArg = args.Length > 0 ? args[0] : JSValue.Undefined;
        var replArg = args.Length > 1 ? args[1] : JSValue.Undefined;

        // Handle regex search
        if (searchArg.Type == JSType.Object && searchArg.AsObject() is JSRegExp regex)
        {
            var isGlobal = regex.Flags.Contains('g');
            var dotnetRegex = regex.DotNetRegex;

            if (replArg.IsCallable)
            {
                return JSValue.FromString(dotnetRegex.Replace(s, m =>
                {
                    var matchArgs = new JSValue[] { JSValue.FromString(m.Value), JSValue.FromDouble(m.Index), JSValue.FromString(s) };
                    return replArg.Call(JSValue.Undefined, matchArgs).ToStringJS();
                }, isGlobal ? int.MaxValue : 1));
            }
            var replacement = replArg.ToStringJS();
            return JSValue.FromString(dotnetRegex.Replace(s, replacement, isGlobal ? int.MaxValue : 1));
        }

        // String search — replace first occurrence only
        var search = searchArg.ToStringJS();
        var idx = s.IndexOf(search, StringComparison.Ordinal);
        if (idx < 0) return JSValue.FromString(s);
        if (replArg.IsCallable)
        {
            var matchArgs = new JSValue[] { JSValue.FromString(search), JSValue.FromDouble(idx), JSValue.FromString(s) };
            var repl = replArg.Call(JSValue.Undefined, matchArgs).ToStringJS();
            return JSValue.FromString(s[..idx] + repl + s[(idx + search.Length)..]);
        }
        var replStr = replArg.ToStringJS();
        return JSValue.FromString(s[..idx] + replStr + s[(idx + search.Length)..]);
    }

    [JSExport(ExpectedArgsLength =2)]
    public static JSValue ReplaceAll(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var search = args.Length > 0 ? args[0].ToStringJS() : "undefined";
        var replacement = args.Length > 1 ? args[1].ToStringJS() : "undefined";
        return new JSString(s.Replace(search, replacement, StringComparison.Ordinal));
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue PadStart(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var targetLen = args.Length > 0 ? (int)args[0].ToNumber() : 0;
        var padStr = args.Length > 1 ? args[1].ToStringJS() : " ";
        while (s.Length < targetLen)
        {
            s = padStr + s;
        }
        if (s.Length > targetLen) s = s[(s.Length - targetLen)..];
        return new JSString(s);
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue PadEnd(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var targetLen = args.Length > 0 ? (int)args[0].ToNumber() : 0;
        var padStr = args.Length > 1 ? args[1].ToStringJS() : " ";
        while (s.Length < targetLen)
        {
            s = s + padStr;
        }
        if (s.Length > targetLen) s = s[..targetLen];
        return new JSString(s);
    }

    public static JSValue Concat(JSValue thisArg, JSValue[] args)
    {
        var result = thisArg.ToStringJS();
        foreach (var a in args)
            result += a.ToStringJS();
        return new JSString(result);
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue At(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var index = args.Length > 0 ? (int)args[0].ToNumber() : 0;
        if (index < 0) index = s.Length + index;
        if (index < 0 || index >= s.Length) return JSValue.Undefined;
        return new JSString(s[index].ToString());
    }

    public static JSValue ToString(JSValue thisArg, JSValue[] args)
    {
        return new JSString(thisArg.ToStringJS());
    }

    public static JSValue ValueOf(JSValue thisArg, JSValue[] args)
    {
        return thisArg;
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue LocaleCompare(JSValue thisArg, JSValue[] args)
    {
        var thisStr = thisArg.ToStringJS();
        var otherStr = args.Length > 0 ? args[0].ToStringJS() : "undefined";
        var cmp = string.Compare(thisStr, otherStr, StringComparison.CurrentCulture);
        return JSNumber.Create(cmp < 0 ? -1 : cmp > 0 ? 1 : 0);
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue Match(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        if (args.Length == 0) return JSValue.Null;
        if (args[0].AsRegExp() is { } regex)
        {
            return regex.TsClrGet("exec").Call(regex, [new JSString(s)]);
        }
        var pattern = args[0].ToStringJS();
        var re = new JSRegExp(pattern);
        return re.TsClrGet("exec").Call(re, [new JSString(s)]);
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue Search(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        if (args.Length == 0) return JSNumber.Create(-1);
        if (args[0].AsRegExp() is { } regex)
        {
            var match = regex.DotNetRegex.Match(s);
            return JSNumber.Create(match.Success ? match.Index : -1);
        }
        var pattern = args[0].ToStringJS();
        var idx = s.IndexOf(pattern, StringComparison.Ordinal);
        return JSNumber.Create(idx);
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue CodePointAt(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var pos = args.Length > 0 ? (int)args[0].ToNumber() : 0;
        if (pos < 0 || pos >= s.Length) return JSValue.Undefined;
        return JSNumber.Create(char.ConvertToUtf32(s, pos));
    }

    public static JSValue Normalize(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        var form = args.Length > 0 && !args[0].IsNullOrUndefined ? args[0].ToStringJS() : "NFC";
        var normForm = form switch
        {
            "NFC" => System.Text.NormalizationForm.FormC,
            "NFD" => System.Text.NormalizationForm.FormD,
            "NFKC" => System.Text.NormalizationForm.FormKC,
            "NFKD" => System.Text.NormalizationForm.FormKD,
            _ => throw new JSRangeError($"The normalization form should be one of NFC, NFD, NFKC, NFKD")
        };
        return new JSString(s.Normalize(normForm));
    }

    [JSExport(ExpectedArgsLength =1)]
    public static JSValue MatchAll(JSValue thisArg, JSValue[] args)
    {
        var s = thisArg.ToStringJS();
        if (args.Length == 0) throw new JSTypeError("matchAll requires an argument");

        Regex dotnetRegex;
        if (args[0].AsRegExp() is { } jsRegex)
        {
            // matchAll requires the global flag
            var flags = jsRegex.Flags;
            if (!flags.Contains('g'))
                throw new JSTypeError("String.prototype.matchAll called with a non-global RegExp argument");
            dotnetRegex = jsRegex.DotNetRegex;
        }
        else
        {
            var pattern = args[0].ToStringJS();
            dotnetRegex = new Regex(Regex.Escape(pattern));
        }

        var realm = Environment.Realm.Current;
        var result = realm.CreateArray();
        var matches = dotnetRegex.Matches(s);
        foreach (Match m in matches)
        {
            var matchArr = realm.CreateArray();
            matchArr.Push(new JSString(m.Value));
            for (var i = 1; i < m.Groups.Count; i++)
                matchArr.Push(m.Groups[i].Success ? new JSString(m.Groups[i].Value) : JSValue.Undefined);
            matchArr.TsClrSet("index", m.Index);
            matchArr.TsClrSet("input", s);
            result.Push(matchArr);
        }
        return result;
    }
}
