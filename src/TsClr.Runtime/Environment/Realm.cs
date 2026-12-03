using TsClr.Runtime.CilBinding;

namespace TsClr.Runtime.Environment;

/// <summary>
/// ES Realm (isolated global environment).
/// Spec reference: 03-runtime-library.md §3
/// </summary>
public class Realm
{
    public JSObject GlobalObject { get; private set; } = null!;
    public JSObject ArrayPrototype { get; private set; } = null!;
    public JSObject ObjectPrototype { get; private set; } = null!;
    public JSObject StringPrototype { get; private set; } = null!;
    public JSObject NumberPrototype { get; private set; } = null!;
    public JSObject FunctionPrototype { get; private set; } = null!;

    private static Realm? _current;
    public static Realm Current => _current ?? throw new InvalidOperationException("No realm initialized");

    private Realm()
    {
        // Set current early so Install() methods can access Realm.Current
        _current = this;

        InitializePrototypes();
        InitializeGlobalObject();
        InstallWebApis();
    }

    private void InitializePrototypes()
    {
        ObjectPrototype = new JSObject();

        // FunctionPrototype must be initialized BEFORE any other prototypes,
        // because creating methods (JSNativeFunction) sets their [[Prototype]]
        // to FunctionPrototype for call/apply/bind support.
        // Function.prototype is a special callable object (ES §20.2.3)
        // Using JSNativeFunction so typeof returns "function"
        FunctionPrototype = new JSNativeFunction((_, __) => JSValue.Undefined, "");
        FunctionPrototype.Prototype = ObjectPrototype;
        // Function.prototype is not constructable — no .prototype property (ES §20.2.3)
        FunctionPrototype.GetProperties().Remove("prototype");

        ArrayPrototype = Builtins.ArrayPrototype.Create();
        ArrayPrototype.Prototype = ObjectPrototype;

        StringPrototype = Builtins.StringPrototype.Create();
        StringPrototype.Prototype = ObjectPrototype;

        NumberPrototype = new JSObject();
        NumberPrototype.Prototype = ObjectPrototype;
    }

    private void InitializeGlobalObject()
    {
        GlobalObject = new JSObject
        {
            Prototype = ObjectPrototype
        };

        GlobalObject.TsClrSet("globalThis", JSValue.FromObject(GlobalObject));
        GlobalObject.TsClrSet("global", JSValue.FromObject(GlobalObject));

        // Function constructor — exposes Function.prototype for call/apply/bind
        var functionCtor = new JSNativeFunction((_, args) =>
        {
            // Function("body") or Function("a", "b", "body") — not fully supported
            return JSValue.Undefined;
        }, "Function", 1) { Prototype = FunctionPrototype };
        functionCtor.TsClrSet("prototype", JSValue.FromObject(FunctionPrototype));
        FunctionPrototype.DefineOwnProperty("constructor",
            CilBinding.PropertyDescriptor.Data(JSValue.FromObject(functionCtor), writable: true, enumerable: false, configurable: true));
        GlobalObject.TsClrSet("Function", JSValue.FromObject(functionCtor));

        // Install attribute-driven global bindings
        // Static bindings (Math, JSON, global functions, encoding, navigator, etc.)
        JSBindingRegistry.InstallBuiltins(this);
        // Instance bindings (need dependencies)
        JSBindingRegistry.Install(this, new Globals.Console());
        JSBindingRegistry.Install(this, new WebApis.PerformanceBindings());

        // Map and Set iterate with entries() and values() respectively
        AliasSymbolIterator("Map", "entries");
        AliasSymbolIterator("Set", "values");
    }

    private void AliasSymbolIterator(string constructorName, string methodName)
    {
        var proto = GlobalObject.TsClrGet(constructorName).TsClrGet("prototype").AsObject() as JSObject;
        var method = proto!.TsClrGet(methodName);
        proto.DefineOwnProperty("@@sym:" + CilBinding.JSSymbol.Iterator.SymbolId,
            CilBinding.PropertyDescriptor.Data(method, writable: true, enumerable: false, configurable: true));
    }

    // All builtin constructors (Object, Array, Number, String, Boolean, Symbol, Promise,
    // TypedArrays, Proxy, RegExp, Iterator, Reflect) are auto-installed via ICreatePrototype.
    // [JSExport]-attributed types (Date, Map, Set, Error, WeakRef, etc.) are auto-installed
    // via JSBindingRegistry.InstallBuiltins().

    // Global functions (eval, isNaN, parseInt, encodeURI, etc.) are now
    // handled by Globals.GlobalFunctions binding class via InstallBuiltins().

    private static readonly HttpClient SharedHttpClient = new() { Timeout = TimeSpan.FromSeconds(30) };

    private void InstallWebApis()
    {
        // FetchApi needs HttpClient injection — registered as instance binding
        JSBindingRegistry.Install(this, new WebApis.FetchApi(SharedHttpClient));

        // XHR needs HttpClient configured before auto-discovery
        WebApis.XmlHttpRequest.Configure(SharedHttpClient);

        // Auto-installed via [JSExport] in InstallBuiltins:
        // AbortController, AbortSignal, CompressionStream, DecompressionStream,
        // URL, URLSearchParams, ReadableStream, WritableStream, TransformStream
    }

    public static Realm CreateDefault()
    {
        var realm = new Realm();
        _current = realm;
        return realm;
    }

    public JSObject CreateObject()
    {
        var obj = new JSObject
        {
            Prototype = ObjectPrototype
        };
        return obj;
    }

    public JSObject CreateObject(int propertyCapacity)
    {
        var obj = new JSObject(propertyCapacity)
        {
            Prototype = ObjectPrototype
        };
        return obj;
    }

    public JSArray CreateArray()
    {
        var arr = new JSArray
        {
            Prototype = ArrayPrototype
        };
        return arr;
    }

    public JSArray CreateArray(JSValue[] elements)
    {
        var arr = new JSArray(elements)
        {
            Prototype = ArrayPrototype
        };
        return arr;
    }

    public JSArray CreateArray(IEnumerable<JSValue> elements)
    {
        var arr = new JSArray(elements)
        {
            Prototype = ArrayPrototype
        };
        return arr;
    }
}
