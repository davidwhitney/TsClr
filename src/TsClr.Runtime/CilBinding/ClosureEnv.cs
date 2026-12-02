namespace TsClr.Runtime.CilBinding;

/// <summary>
/// Closure environment: holds captured variables as an indexed array.
/// Shared between the outer scope and inner functions for mutation visibility.
/// Spec reference: 03-runtime-library.md §4
/// </summary>
public class ClosureEnv
{
    private readonly JSValue[] _slots;
    public ClosureEnv? Parent { get; }

    public ClosureEnv(int slotCount, ClosureEnv? parent = null)
    {
        _slots = new JSValue[slotCount];
        for (var i = 0; i < slotCount; i++)
            _slots[i] = JSValue.Undefined;
        Parent = parent;
    }

    /// <summary>Slots that alias a slot of another env; null until the first Link.</summary>
    private (ClosureEnv? Env, int Index)[]? _links;

    public JSValue Get(int index) =>
        _links?[index] is { Env: { } env } link ? env.Get(link.Index) : _slots[index];

    public void Set(int index, JSValue value)
    {
        if (_links?[index] is { Env: { } env } link)
            env.Set(link.Index, value);
        else
            _slots[index] = value;
    }

    /// <summary>
    /// Make a slot share the variable held in another env's slot, so writes through
    /// either one are seen by both. Used to relay captures through intermediate functions.
    /// </summary>
    public void Link(int index, ClosureEnv target, int targetIndex)
    {
        // Point straight at the owning slot so chains do not grow.
        while (target._links?[targetIndex] is { Env: { } next } link)
        {
            target = next;
            targetIndex = link.Index;
        }

        _links ??= new (ClosureEnv?, int)[_slots.Length];
        _links[index] = (target, targetIndex);
    }

    /// <summary>
    /// Thread-local stack of active closure environments.
    /// When a function with a closure env is called, its env is pushed here.
    /// The function body reads it via Current.
    /// </summary>
    [ThreadStatic]
    private static Stack<ClosureEnv>? _envStack;

    private static Stack<ClosureEnv> EnvStack => _envStack ??= new Stack<ClosureEnv>();

    public static ClosureEnv? Current => EnvStack.Count > 0 ? EnvStack.Peek() : null;

    public static void Push(ClosureEnv env) => EnvStack.Push(env);
    public static void Pop() { if (EnvStack.Count > 0) EnvStack.Pop(); }
}
