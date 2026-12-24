# IEC 61131-3 Compliance

STruC++ implements the Structured Text (ST) language from IEC 61131-3. This document lists supported features and known gaps. The compiler also supports common CODESYS extensions where noted.

## Data Types

| Type | Status | Notes |
|------|--------|-------|
| BOOL | Supported | |
| BYTE, WORD, DWORD, LWORD | Supported | |
| SINT, INT, DINT, LINT | Supported | |
| USINT, UINT, UDINT, ULINT | Supported | |
| REAL, LREAL | Supported | REAL arithmetic and REAL functions (SQRT, SIN, COS, ...) compute in single precision; an untyped real literal (`1.5`) takes the type the whole expression needs, so it is a float next to a REAL and a double next to an LREAL; an integer variable beside it decides nothing (`way - i * 0.1` is all double when `way` is an LREAL), and where nothing decides, it is an LREAL (CODESYS) |
| TIME | Supported | Nanosecond precision, int64_t storage |
| DATE | Supported | |
| TIME_OF_DAY | Supported | `TOD - TOD`, `DT - DT` and `DATE - DATE` give a TIME |
| DATE_AND_TIME | Supported | |
| LTIME, LTOD, LDT | Supported | 64-bit nanoseconds, sharing TIME/TOD/DT storage. Literals `LT#`, `LTIME#`, `LTOD#`, `LDT#`; implicit TIME→LTIME, TOD→LTOD, DT→LDT |
| LDATE | Not implemented | Needs nanoseconds; DATE stores whole days, so it cannot share DATE's representation |
| STRING | Supported | Parameterized length: STRING(N) (CODESYS) or STRING[N] (IEC 61131-3 Ed.3), default 254. N is 1 to 65535 (the maximum is Implementer specific: 6.4.2.2, Table 10 note k); outside that range is a compile error. N may name an integer constant |
| WSTRING | Supported | Parameterized length: WSTRING(N) or WSTRING[N], N in code units, 1 to 65535 as for STRING |
| CHAR, WCHAR | Supported | |

### Derived Types

| Type | Status | Notes |
|------|--------|-------|
| TYPE ... END_TYPE | Supported | Type aliases |
| STRUCT ... END_STRUCT | Supported | With nested structs. An access path naming an element its type does not declare (`s.nosuch`, `arr[1].inner.nosuch`, `fb.nosuch`) is an error at the ST line (§6.4.4.6.1; Table 41 features 6a, 7) — for structures, local or from a library manifest, and user function blocks. A library block's members are not judged: its manifest omits what it inherits, its methods and its properties |
| Enumerations | Supported | §6.4.4.2, Table 11 feature 1: stored as INT. Compared only with a value of its own type; Table 38 admits SEL, MUX, EQ and NE, and a value of one is not converted to or from an integer in an assignment or a parameter (§6.6.1.6, Figure 11). `TO_*` yields its number. `<`, `>`, `<=` and `>=` between two values of one enumeration also compile, outside Table 38 CODESYS conversions `TO_<E>(x)` / `<T>_TO_<E>(x)` give the member of integer value x, `<E>_TO_<T>(e)` / `TO_<T>(e)` its value. An enumeration from a library is used as a local one: typed literals (`E#M`), unqualified members, CASE labels, comparisons and debugging; an unqualified name that is also a member of a project enumeration is the project's. Under `{attribute 'qualified_only'}`, members must be written `E#M`, as in CODESYS |
| Data types with named values | Supported | §6.4.4.3, Table 11 feature 2: `T : USINT (A := 0, B := 1) := B`. The base is an integer or bit-string type, and stored at its width; every value must fit it. Its values are values of the base type: a constant or calculation may be assigned (`x := 27`, `x := A + 1`), they compare and compute as the base, and convert implicitly as the base does (Figure 12) in assignments and input/output parameters, not in-outs. Standard functions other than SEL, MUX, EQ and NE (`ADD`, `MAX`, `LIMIT`, …) do not take one |
| One declaration per type name | Supported | A `TYPE` name declared twice in one compilation (one file or several) is an error at the second declaration (§6.4.4.1.1, §6.9.1: one name, one element of the global namespace). A project type of the same name as a library type replaces the library's. Data types, functions, function blocks, programs and interfaces share one name space (§6.9.1; CODESYS "Shadowing Rules" looks POU and type names up as one step): two of them with one name are an error that names both places, and so is a top-level VAR_GLOBAL with the name of one, or of another global. Any other variable, a member or a method may have such a name |
| Initialized type declarations | Supported | A type may carry its own default (`Setpoint : REAL := 25.0;`, `Origin : Point := (x := 0.0);`), inherited by every declaration of the type that has no initializer |
| ARRAY (1D) | Supported | Arbitrary bounds: ARRAY[1..10] OF INT. A bound is a constant expression (6.4.4.5.1, 6.6.1.2.4): integers, integer constants (the POU's or method's own, global ones) and named values with `+ - * / MOD`, a sign and parentheses |
| ARRAY (2D) | Supported | ARRAY[1..3, 1..4] OF REAL |
| ARRAY (3D) | Supported | ARRAY[1..3, 1..4, 1..5] OF INT |
| ARRAY OF function block | Supported | Declaration, member access, element invocation (`units[i](step := 1.0)`) and method calls on elements (`units[0].M()`) |
| ARRAY[*] (VLA) | Supported | Variable-length VAR_IN_OUT arrays (1D and 2D) of functions and function blocks; a function block's view is bound to the caller's array on each call |
| Subranges | Supported | Runtime validation. A variable without an initial value starts at the lower limit |
| REF_TO | Supported | IEC reference type (explicit dereference) |
| REFERENCE_TO | Supported | CODESYS reference type (implicit dereference), to an elementary type, a STRING / WSTRING, a structure, an array or a block instance (`r.n`, `r()`); `REF_TO` likewise (`p^.n`). A `REFERENCE TO` input of a block or method is bound by the call (`fb(refData := d)`, CODESYS "Data Type: REFERENCE TO"): the argument is a variable of the referenced type or a REFERENCE TO one. `r REF= other` with `other` a REFERENCE TO binds to what it refers to. A reference to a block may be bound to a derived one, whose own methods, properties and body then run, also through a member (`s.r.M()`), an element (`a[i].M()`) or a method's result. `r REF= v` and `r : REFERENCE TO T := v` take a variable of the type itself: under another name or a subrange of it, a structure or block derived from it, an array with the same bounds, a STRING of the same length; any other is an error (6.4.4.10.3). It is bound in its declaration by `r : REFERENCE TO T REF= v` (also `:= v`, `:= ADR(v)`), and may refer to an array given in place (`REFERENCE TO ARRAY[1..3] OF INT`) |
| POINTER TO | Supported | CODESYS pointer type with dereference via ^; initialised in its declaration with `ADR(v)` of a global or a variable of the same POU (a REF_TO with `REF(v)`, 6.4.4.10.2), also as a member or an element (`cam : MC_CAM_REF := (pce := ADR(points))`); `v` may be declared later, `ADR(a[2])` and `ADR(s.f)` take a constant index. `p[i]` is `(p + i * SIZEOF(type))^`, a value and a target, with members (`p[i].x`) and methods; `p + n` counts bytes (CODESYS "Data Type: POINTER TO"). In the C++ backend, whose variables carry their forced value, both count in the bytes of the IEC type. `POINTER TO ARRAY[...]` takes constant bounds as an array does. A pointer to a pointer is dereferenced once per level (`pp^^`). THIS where a POINTER TO is wanted is the address of the own instance (CODESYS "THIS"); a pointer to a block it is not derived from is an error |

### Not Implemented

| Type | Notes |
|------|-------|
| UNION | CODESYS extension |

## Program Organization Units

| POU | Status | Notes |
|-----|--------|-------|
| PROGRAM | Supported | With CONFIGURATION/RESOURCE/TASK structure |
| FUNCTION | Supported | With return type, all parameter modes |
| FUNCTION_BLOCK | Supported | Instantiation, invocation, member access. An instance is called by a statement and its outputs are read after it (§7.3.3.2.4); a call inside an expression, `IF ton1(IN := x).Q THEN`, is an error that says so |
| INTERFACE | Supported | Method prototypes, EXTENDS, interface variables, `?=` — see [Interfaces](#interfaces-666). `PROPERTY` in an INTERFACE (CODESYS) too |

## Variable Declarations

| Feature | Status | Notes |
|---------|--------|-------|
| VAR | Supported | Local variables |
| VAR_INPUT | Supported | Input parameters |
| VAR_OUTPUT | Supported | Output parameters |
| VAR_TEMP | Supported | Created and initialised (declared initial value, else the type default) at each call (§6.5.2.1). In a `FUNCTION_BLOCK` it is a local of the body, not part of the instance: it does not keep its value between calls, is not in the debug map, and cannot be reached from outside (`inst.t`), from a method (§6.6.7.2.3 rule 4) or from a derived block. A function block instance in `VAR_TEMP` is refused (§6.6.3.2 item 17). A temporary lives on the task's stack, so a large array there needs stack room on a board. Earlier versions kept a block's `VAR_TEMP` per instance; a program that relied on that now sees the IEC behaviour. In a `PROGRAM` the same: a local of `run()`, initialised at each call, not in the debug map |
| Edge inputs `BOOL R_EDGE` / `BOOL F_EDGE` | Supported | On a `FUNCTION_BLOCK` `VAR_INPUT` (§6.6.3.2 item 13, Annex A `Edge_Decl`, Table 40 feature 6). The body sees the output Q of an implicit R_TRIG / F_TRIG on the input (Table 44); the caller's value stays readable as the input. The edge memory is one hidden `bool` per input, FALSE at every start (cold or warm; it is not retained): an `R_EDGE` input already TRUE at the first call is an edge, and so is an `F_EDGE` input already FALSE (Table 44 NOTE). Refused: on another type or section, with an initial value, on a `FUNCTION`, `METHOD` or interface prototype (no instance holds the trigger), read in a method (§6.6.7.2.3 rule 3), and read in a derived block's body (the edge is detected in the declaring block's body, which a derived block runs with `SUPER()`; IEC does not say what a derived body reads, so it is refused rather than guessed). `R_EDGE` / `F_EDGE` stay usable as variable names. On a `PROGRAM` (Table 47 feature 6a): not implemented, refused |
| Access specifier on `VAR` | Supported | `VAR PUBLIC` / `PROTECTED` / `PRIVATE` in a `FUNCTION_BLOCK` (§6.6.5.10, §6.6.7.2.6), enforced for access from outside and from derived blocks. A `VAR` with no specifier keeps this compiler's earlier behaviour (readable and writable from outside), not IEC's default `PROTECTED`. `INTERNAL` (namespaces) is not implemented. Refused on any other section (§6.6.7.2.6) |
| VAR_IN_OUT | Supported | In-out parameters — see below |
| VAR_EXTERNAL | Supported | References either a CONFIGURATION or a file-level VAR_GLOBAL |
| VAR_GLOBAL | Supported | Global variables (CONFIGURATION-scoped or file-level) |
| CONSTANT | Supported | Compile-time constants |
| VAR_INPUT CONSTANT (CODESYS) | Supported | A constant input: its value comes from its declaration or the instance's initial assignment (`f : FB := (k := 9)`); written neither in the block's body or methods nor through the instance (`f.k := v`). Passing it in a call is accepted |
| VAR_STAT (CODESYS) | Supported | In a program, function, function block or method: initialized once, kept between calls, one storage for the POU shared by every instance (a C++ static). Not in the debug table; `VAR_STAT RETAIN` / `PERSISTENT` is refused |
| RETAIN | Supported | Allowed on `VAR`, `VAR_INPUT`, `VAR_OUTPUT` and `VAR_GLOBAL`, per IEC 61131-3. Rejected on `VAR_IN_OUT` / `VAR_TEMP` / `VAR_EXTERNAL`, and inside a `FUNCTION` or `METHOD` (no instance, nothing to retain). `VAR_TEMP` starts at its initial value on every call |
| PERSISTENT | Partial | Accepted and treated as `RETAIN`. CODESYS also keeps a PERSISTENT value across a program download; that is not implemented, so the weaker shared guarantee is what is claimed |
| NON_RETAIN | Supported | Accepted and treated as the default (a plain `VAR` is already non-retained). Rejected when combined with `RETAIN` or `CONSTANT`. A `VAR` / `VAR_INPUT` / `VAR_OUTPUT NON_RETAIN` member of a function block stays out of an instance declared `RETAIN` (§6.5.6.2), for a library block too (its manifest marks the member `nonRetain`) |
| Retained values across an upload | Supported | An upload is a warm restart (§6.5.6.1 rule 1): every retained variable that still exists, by name, gets its value back. An element of an array of structures or blocks is named by its own subscript and member, so a resized array (`ARRAY [1..4] OF ZONE` -> `[1..5]` or `[1..3]`) keeps every element whose subscript still exists; new elements start from their initial values (§6.5.6.2), removed ones are dropped. A retained value of an enumerated or named-value type (§6.4.4.2, §6.4.4.3) is kept when the type's old member list is the START of the new one (same names, order and values; members only appended — decision 26); any other change of the type (reorder, rename, removal, a changed value or base) drops it and the variable starts from its initial value. A changed subrange drops it too |
| AT %IX0.0 | Supported | Located variables (I/Q/M areas, X/B/W/D/L sizes) |
| Multiple names | Supported | `a, b, c : INT := 0;` |
| Initialization | Supported | `:= expression` |
| Array initialization | Supported | `:= [1, 2, 3]` and the bracket-less `:= 1, 2, 3`. Multi-dimensional arrays take either a flat row-major list or a nested one (`:= [[1, 2], [3, 4]]`), where each inner list fills one row from its own bound. Nesting depth and value count are validated against the declared dimensions |
| Array repetition | Supported | `:= [10(0)]`, `:= [3(1), 2(5)]`, `:= [7, 4(2), 9]`. The repeated value may be a structure initializer. Max count 65536 |
| Structure initialization | Supported | `:= (x := 1.0, y := 2.0)`; nested, in array literals, and for FB instances. Omitted elements keep their own declared default. Only valid as a declaration's initial value, as in the standard — one written inside a statement is rejected. An element the structure does not have (e.g. a member of a nested structure named at the outer level) is an error at its ST position (§6.4.4.6.2); not checked for a function block's initial inputs |
| STRUCT element defaults | Supported | Scalar, array-literal and structure-initializer defaults on a STRUCT element all carry their values |

### VAR_IN_OUT rules

| Rule | Notes |
|------|-------|
| Assigned at every call | An in-out left unassigned is an error, including on a later call to an instance an earlier call assigned |
| Argument is a variable | A literal or an expression result is refused. An array element, a struct field or the calling POU's own in-out are accepted — the root of the access chain is what is checked |
| Argument is writable | Must be a non-`CONSTANT` variable from `VAR`, `VAR_TEMP`, `VAR_OUTPUT`, `VAR_IN_OUT` or `VAR_EXTERNAL` of the calling POU. The caller's own `VAR_INPUT` is refused |
| No implicit conversion | The argument's type must match the parameter's. Checked for a whole elementary variable; an element or field is left to C++ |
| Unnamed arguments allowed | They fill the slots the named ones did not claim, in declaration order |
| Used only in the body and the call | `inst.someInOut` is refused for read and write, as is capturing one with `=>` |
| Out of reach from a method | A method cannot use the in-outs of the block that owns it; it may declare its own |
| No qualifier | `CONSTANT`, `RETAIN` and `NON_RETAIN` are refused |
| No initial value | `:= value` on an in-out declaration is refused |
| Not a reference type | `REF_TO` / `REFERENCE TO` is refused. Not enforced for an interface imported from a library |
| Passing mechanism | The in-out IS the caller's variable (§3.48). A function takes its in-outs as C++ references. A function block binds each in-out by reference, once, before the call — a function block instance, an `ARRAY [*]`, and a scalar, structure, string or fixed-bound array named by a variable, element or field — so its body reads and writes the caller's storage. Copied in and back instead: a bit or partial access (`w.3`, `w.%B1`), a shared global (copied under its lock), an actual of another declared type (a `STRING(10)` for a `STRING`), and a block from a library archive built before by-reference binding (a warning names it; rebuild the archive) |
| Debugging an in-out | An opened instance shows each value in-out as a live, read-only view of the bound variable (`indirect` in debug-map.json, with `target` naming that variable when every call binds the same one). It is forced at the variable's own name; the runtime refuses a force or write at the view. A function block in-out and an `ARRAY [*]` in-out (a view whose length is known only at the call) get no entry of their own: they are aliases, debugged at the caller's variable, and the build lists them as not debuggable for that reason |
| RETAIN instance | A `RETAIN` instance does not retain its in-outs (§6.5.6: no `RETAIN` on `VAR_IN_OUT`): what they show belongs to the caller. A warning says so |
| Function block instance | On `VAR_INPUT` read-only and not callable; on `VAR_IN_OUT` read, written and callable, held as a pointer with no copy back; on `VAR_EXTERNAL` callable. Its outputs are readable but not writable in all three |

### Initialization gaps

| Form | Notes |
|------|-------|
| Repetition with no value | `:= [10()]` (ten copies of the element default) — write `:= [10(0)]`, or omit the elements entirely. Matches matiec and CODESYS, which also require a value |

## Operators and Expressions

| Category | Operators | Status |
|----------|-----------|--------|
| Arithmetic | `+`, `-`, `*`, `/`, `MOD`, `**` | Supported; REAL `**` computes like `EXPT`, in single precision |
| Comparison | `=`, `<>`, `<`, `>`, `<=`, `>=` | Supported |
| Logical | `AND`, `OR`, `XOR`, `NOT` | Supported |
| Bitwise | `AND`, `OR`, `XOR`, `NOT` (on bit types) | Supported; on BOOL both operands are evaluated (7.3.2 rule 4 leaves the extent to the implementer) |
| Short-circuit | `AND_THEN`, `OR_ELSE` | Supported, as in CODESYS (not in IEC 61131-3): BOOL only, the right side is evaluated only when the left does not decide; they bind as `AND` and `OR` and are keywords. A bit of a BYTE or WORD (`w.3`) is a BOOL here too. CODESYS's data type BIT (one bit of a byte, in a STRUCT or a block) is not supported: an error where it is declared |
| Bit shift | `SHL`, `SHR`, `ROL`, `ROR` | Supported |
| Assignment | `:=` | Supported. An array, structure or block where a single value is, or the other way round, is an error at its line, also through `p^`, as an argument and as a bound of FOR |
| Reference assign | `REF=` | Supported. The source is a variable, `THIS^`, or a call that returns a REFERENCE TO; a value is an error. A method may be called on what a call returns: `F(x).M()` |
| Dereference | `^`, `DREF()` | Supported |
| Reference | `REF()` | Supported |
| Parentheses | `( )` | Supported |
| Function call | `name(args)` | Supported (positional + named). A formal call maps its arguments by name in any order, and an omitted input takes its declared initial value (§6.6.1.4.2), for a library function too, as does a trailing input a positional call omits; a positional argument after a named one, or a parameter named twice, is an error; a `VAR_OUTPUT` is written back with `=>` (§6.6.2.2) |
| Method call | `obj.method(args)` | Supported. Calls with side effects that are operands of one operator, or arguments of one call, are evaluated left to right (7.3.2) |
| Array access | `arr[i]`, `arr[i, j]` | Supported — the index count is validated against the declared rank, and an index that is no integer, bit string or enumerated value (`a[TRUE]`, `a[1.5]`, also `p[r]` of a pointer) is an error (6.4.4.5.1) |
| Field access | `struct.field` | Supported |
| Partial access | `var.0`, `var.%X0`, `var.%B1`, `var.%W0`, `var.%D1` | Supported — read and write. Also accepted on the integer types, which warns, as CODESYS's SA0148 does |
| Typed literals | `INT#5`, `DINT#42`, `REAL#3.14`, `INT#-5` | Supported; a negative value on an unsigned type is an error |
| Integer literals | `9223372036854775807`, `16#FF`, `1_000` | Supported — the full 64-bit LINT/ULINT range is preserved exactly; a value wider than ULINT is rejected |
| Duration literals | `T#14ms`, `TIME#1h_2m`, `LT#14.7s`, `T#-14ms`, `TIME#+2s` | Supported — a sign after the prefix applies to the whole duration (Table 8); `-T#14ms` is the same value |
| NEW | `__NEW(type)`, `__NEW(type, size)` | Supported |
| DELETE | `__DELETE(ptr)` | Supported |

## Control Structures

| Structure | Status | Notes |
|-----------|--------|-------|
| IF / ELSIF / ELSE / END_IF | Supported | |
| FOR / TO / BY / DO / END_FOR | Supported | With optional BY (step). The sign of the step's value sets the direction; a step that is not a literal is evaluated once, before the first iteration |
| WHILE / DO / END_WHILE | Supported | |
| REPEAT / UNTIL / END_REPEAT | Supported | |
| CASE / OF / END_CASE | Supported | Integer, bit, and enum selectors |
| EXIT | Supported | Break from loop |
| CONTINUE | Supported | Next iteration of the innermost FOR, WHILE or REPEAT; an error outside a loop |
| RETURN | Supported | Early return from POU |

## OOP Extensions

| Feature | Status | Notes |
|---------|--------|-------|
| Methods | Supported | On FUNCTION_BLOCK, with return types. A method without an access specifier is `PUBLIC` (CODESYS), not IEC's default `PROTECTED`. A variable may share a method's name (own, inherited or of an implemented interface); its C++ member is renamed |
| Properties (GET/SET) | Supported | Of any type, also STRING, a structure, an array, a pointer: a member or element of one can be read (`c.P.a`), a whole value is assigned, also by a block's output (`=>`). A property has no address: writing a member of one, `ADR`, `REF`, `REF=`, an in-out and a function's output are refused, since they would act on the copy its GET gives. Virtual getter/setter methods in C++ (`get_NAME()` / `set_NAME(v)`). Also declared on an INTERFACE (CODESYS): `PROPERTY nCount : INT END_PROPERTY` (GET and SET) or with `GET END_GET` / `SET END_SET` naming the accessors; a block implementing it provides each, same type, PUBLIC or INTERNAL; read and written through an interface variable or array element. Written on an array element (`fa[2].p := v`) calls the setter |
| Inheritance (EXTENDS) | Supported | Single inheritance — see [Function block inheritance](#function-block-inheritance-66727-11) |
| Interfaces (IMPLEMENTS) | Supported | Multiple interfaces, generates C++ abstract classes — see [Interfaces](#interfaces-666) |
| ABSTRACT | Supported | Abstract FB (no instantiation) and abstract methods (pure virtual). An abstract FB need not hold an abstract method (§6.6.7.5 leaves FBs to the implementer). An abstract type is accepted as an in-out (§6.6.5.8.2); as a `VAR_INPUT` it is refused (an input holds a copy) |
| FINAL | Supported | Sealed FB and methods |
| OVERRIDE | Supported | Method override with C++ override specifier |
| PUBLIC/PRIVATE/PROTECTED/INTERNAL | Supported | On methods, properties and `VAR` sections. INTERNAL (6.6.5.9) is access within the namespace: the whole compilation unit here; a library exports PUBLIC methods only. `INTERNAL` stays usable as a name elsewhere |
| FB_Init / FB_Reinit / FB_Exit (CODESYS) | Supported | `FB_Init` runs for every instance after its implicit initialization and before its initial assignments; inputs after `bInitRetains` / `bInCopyCode` are set at the declaration, `fb : T(p := 1) := (x := 2)`, named, an omitted one at its initial value. With EXTENDS each block's FB_Init runs, base first; a derived FB_Init repeats the base's inputs first; `SUPER^.FB_Init` is refused. `bInitRetains` is TRUE and `bInCopyCode` FALSE (no online change; retained values are restored after FB_Init). `FB_Exit` runs when the instance is destroyed (`__DELETE`, end of a function call, program end), derived first; never for a copy. `FB_Reinit` is only called by the application. An initial value for an array of such instances is refused. Works for library blocks (manifest `fbInit`, `fbExit`). The modbee output writes `image_exit` and `image_reinit` for the runtime, only when a block has the method: `FB_Exit(FALSE)` before a cold start, a download or an unload, the reverse order of `FB_Init`; an online change that moves the data initialises the new instances first (`FB_Init(FALSE, TRUE)`), then `FB_Exit(TRUE)` on the old ones, the copy, and `FB_Reinit` on the new ones (a block's own or its nearest base's). CODESYS calls `FB_Exit` before `FB_Init` there |
| THIS | Supported | `THIS.m()`, `THIS.v`, and a bare `THIS` (the own instance, e.g. passed to an interface input, §6.6.5.7.2); CODESYS `THIS^`, `THIS^.v` and `THIS^.m()` too |

### Function block inheritance (6.6.7.2.7-11)

| Rule | Notes |
|------|-------|
| Body (6.6.7.2.9) | Not inherited: a derived block runs its own body, and the base body only where it calls `SUPER()` (IEC form; CODESYS `SUPER^()` too). `SUPER()` has no parameters, occurs once in the body, not in a loop, and not in a method; it needs an EXTENDS |
| Dynamic binding (6.6.7.2.9 rule 4, 6.6.8.3) | The call of a block is bound dynamically: an instance of a derived block passed to an in-out of its base type runs the derived body. Every block that is not `FINAL`, or that EXTENDS another, has a virtual body (it already had a virtual destructor, so an instance does not grow) |
| In-out polymorphism (6.6.8.3) | An in-out of block type T takes an instance of T or of a block derived from T that adds no in-out; anything else is refused |
| Names (6.6.7.2.9 rule 3, 6.6.5.5.5 rule 2) | A derived block's variable may not repeat a base variable's name, nor its method a base variable's name |
| OVERRIDE (6.6.5.5.3, 6.6.7.2.10) | A method replacing an inherited one with the same signature. Without `OVERRIDE`, or with another access specifier, it still builds with a **warning** (CODESYS overrides without the keyword); implementing an inherited `ABSTRACT` method needs no `OVERRIDE`. `ABSTRACT OVERRIDE` is refused (6.6.5.8.3). A `PRIVATE` method is not inherited (6.6.5.5.2 rule 1): `OVERRIDE` of it is refused |
| ABSTRACT completeness (6.6.5.8.2, 6.6.5.8.3) | A non-abstract block implements every inherited `ABSTRACT` method and every prototype of an interface a base implements |
| SUPER.m() (6.6.5.7.3) | Static call of the base's method, in the body or a method of a derived block |
| Access (6.6.5.9, 6.6.5.10) | `PRIVATE` method or variable: its own block only. `PROTECTED`: its block and the blocks derived from it |
| Inherited in-outs (6.6.5.5.2 rule 2) | A derived block's body uses its base's `VAR_IN_OUT` as its own (through the binding), and a call of the derived block binds the base's in-outs as well as its own; positional parameters list the base's first |
| Library | A library block may EXTEND a block of the same library. Its manifest entry names the base (`extends`, `isAbstract`) and lists the inherited inputs, outputs, in-outs and locals before its own, so a program instantiates and calls it like any block. A program block extending a library block is not supported yet (the base's variables are not in its scope) |

### Interfaces (6.6.6)

| Rule | Notes |
|------|-------|
| Method prototypes (6.6.6.3) | `VAR_INPUT`, `VAR_OUTPUT`, `VAR_IN_OUT` and a result only; any other section is refused |
| IMPLEMENTS (6.6.6.4) | One or more interfaces. Every prototype, inherited ones included, must be implemented (else the block must be `ABSTRACT`) with the same signature — names, types and order of all parameters and the result (§3.87) — and `PUBLIC` or `INTERNAL` access. Only interfaces may be named |
| EXTENDS (6.6.6.6) | An interface may extend any number of interfaces and inherits their prototypes. Refused: a base that is not an interface, recursion, and a prototype repeating one of a base. An interface reached along several paths (`A1`, `A2` both extending `A`, a block implementing both) is one base |
| Interface variable (6.6.6.2 b, 6.6.6.5) | A reference to an instance, `NULL` until assigned. Declared in `VAR`, `VAR_INPUT`, `VAR_OUTPUT`, `VAR_TEMP`, as a method or function input or result, and as an array element type. Initial value: an instance, another interface variable or `NULL` |
| Assignment (6.6.6.5.1) | Takes an instance of a block implementing the interface or derived from one, a variable of the same or a derived interface, or `NULL` — in `:=`, in an initial value and when passed to an input (`pump(Motor := motor1)`). Anything else is refused; an interface into a non-interface variable needs `?=` |
| Comparison (6.6.6.5.1) | `=` and `<>` with a variable of the same interface (same instance, or both `NULL`) or with `NULL`. Other operators and other types are refused |
| Method call | `m.M(...)` on an interface variable, an element (`motors[i].M()`) or a member path. An array element of function block instances takes method calls the same way |
| Recursion (6.6.1.1, target `modbee`) | As CODESYS: a function that certainly calls itself is refused (C0224), a method or block body that may is warned of (C0298) and has room for 32 levels, or what `{attribute 'estimated-stack-usage'}` gives. A call through an interface or a pointer can reach the blocks whose instances are given to it anywhere in the program, so a block that passes a call on to a part of another type is no recursion; a function that may be called again only that way is warned of |
| NULL method call (6.6.6.5.2) | A runtime error, reported like a NULL `REF_TO` dereference: `NullReferenceException` where the build has exceptions (the host runtime stops the POU), `iec_runtime_fault(IecFault::NullReference)` on boards built without them. Check `m <> NULL` first |
| Not an in-out (6.6.6.2 b) | A `VAR_IN_OUT` of an interface type is refused. An array of interface references is an array variable, which `In_Out_Var_Decl` admits (`Array_Var_Decl`, `Array_Conform_Decl`), so `VAR_IN_OUT m : ARRAY[*] OF I_MOTOR` is accepted |
| Not a global (Annex A) | `Global_Var_Decl` and `External_Decl` admit no interface type: an interface-typed `VAR_GLOBAL` / `VAR_EXTERNAL` is refused |
| Global instance | A shared global instance (`VAR_EXTERNAL`, file-level global) cannot be assigned to an interface variable or be the source of `?=`: it is accessed under its own lock, which a reference would bypass. Not implemented |
| Assignment attempt `?=` (6.6.6.7) | Table 52 feature 1: target an interface variable, source an interface variable, a block instance or `NULL`; the result is a reference when the instance implements the target interface, else `NULL`. Uses no RTTI (boards build with `-fno-rtti`). Feature 2, `?=` to a `REF_TO`, and `ST?` in IL are not implemented |
| Debugger and RETAIN | An interface variable holds no value of its own: it is not listed in the debug map and is not retained |
| Library | A block from a library archive may take and use interfaces (`VAR_INPUT Motor : I_MOTOR`). The manifest does not describe interfaces yet, so a program cannot declare a variable of a library's interface type |

## Standard Functions

All IEC 61131-3 standard functions are implemented in the C++ runtime:

| Category | Functions |
|----------|-----------|
| Numeric | ABS, SQRT, LN, LOG, EXP, EXPT |
| Trigonometric | SIN, COS, TAN, ASIN, ACOS, ATAN, ATAN2 |
| Selection | SEL, MIN, MAX, LIMIT, MUX (MIN, MAX and LIMIT also on STRING; LIMIT is `MIN(MAX(IN, MN), MX)`, also when MN > MX; inputs may be any expressions) |
| Comparison | GT, GE, EQ, LE, LT, NE |
| Bitwise | AND, OR, XOR, NOT, MOVE |
| Bit Shift | SHL, SHR, ROL, ROR |
| Type Conversion | *_TO_* (INT_TO_REAL, DINT_TO_STRING, etc.) |
| String | LEN, LEFT, RIGHT, MID, CONCAT, FIND, REPLACE, INSERT, DELETE, UPPER, LOWER, TRIM (LEN and FIND return a signed INT; INSERT(IN1, IN2, P) inserts after the first P characters, as in CODESYS; string literals may be arguments and comparison operands; `<`, `>`, `<=`, `>=` compare strings) |
| System | ADR, SIZEOF |

## Standard Function Blocks

Bundled as a compiled `.stlib` library (`libs/iec-standard-fb.stlib`):

| FB | Description |
|----|-------------|
| TON | On-delay timer |
| TOF | Off-delay timer |
| TP | Pulse timer |
| CTU | Count-up counter |
| CTD | Count-down counter |
| CTUD | Up/down counter |
| R_TRIG | Rising edge detector |
| F_TRIG | Falling edge detector |
| SR | Set-dominant bistable |
| RS | Reset-dominant bistable |

Both counting inputs are sampled on the rising edge, as IEC 61131-3 declares them
(`CU : BOOL R_EDGE`, `CD : BOOL R_EDGE`). A count is registered on the scan where
the input goes FALSE to TRUE, for `CD` exactly as for `CU`.

The counting range follows CODESYS rather than the standard's `PVmin`/`PVmax`:
counting up stops at `PV`, which CODESYS documents as the "upper limit for
incrementing", and counting down stops at 0, which it decrements towards "as long
as `CV` is greater than 0". CODESYS reaches that range by typing `CV` and `PV` as
`WORD`, a deviation from IEC that it documents; these blocks keep the IEC types
and express the same range through the `PV` and 0 guards.

`CTUD` keeps the standard's `IF NOT (CU AND CD)` guard, so simultaneous rising
edges on `CU` and `CD` leave `CV` unchanged. CODESYS does not document that case.

## Project Structure

| Feature | Status | Notes |
|---------|--------|-------|
| CONFIGURATION | Supported | |
| RESOURCE ... ON | Supported | |
| TASK ... WITH INTERVAL | Supported | |
| Program instances | Supported | `name : programType` with task assignment |
| VAR_GLOBAL in configuration | Supported | |
| Namespace configuration | Supported | Via pragmas |

## Language Extensions

| Feature | Status | Notes |
|---------|--------|-------|
| Nested comments `(* (* *) *)` | Supported | Arbitrary nesting depth |
| Pragmas `{...}` | Supported | Including `{external}` for inline C++ |
| Conditional pragmas (CODESYS) | Supported | `{define x}`, `{define x 'value'}`, `{undefine x}` (to the end of the POU, or of the file outside one), `{IF cond}`, `{ELSIF cond}`, `{ELSE}`, `{END_IF}`, worked out before the text is read: what is left out need not be valid ST. Conditions: `defined(x)`, `hasvalue(x, 'value')`; in the implementation part also `defined (variable: v)`, `(type: t)`, `(pou: p)`, `(pou: fb.method)`, `hasattribute (pou: p, 'a')`, `hasattribute (variable: v, 'a')`, `hastype (variable: v, INT)`, `hasconstantvalue (c, 10, >)`; `NOT`, `AND`, `OR`, parentheses. `defined(IsLittleEndian)` and `defined(IsFPUSupported)` hold; what holds in the whole project is `CompileOptions.defines`. Taken in declarations and around POUs too, as TwinCAT does, with `defined(x)` and `hasvalue()` only. Not: `defined (task: ..)`, `(resource: ..)` (CODESYS has them not either), `hasconstanttype` |
| Attribute pragmas (CODESYS) | Supported | `{attribute 'name'}` / `{attribute 'name' := 'value'}` before a POU, method, property, TYPE, variable section or declaration. `qualified_only` on an enumeration: its values are written `E.value` only (a bare one is refused, in bodies and initial values) and are no bare names, so two such enumerations may share value names. `strict` on an enumeration: no arithmetic (no FOR counter), no constant or variable of another type assigned; for a data type with named values, whose values otherwise compute as the base type (an IEC enumeration is already strict). `hide`, `conditionalshow`: the variable (or every member of a block so decorated) is left out of the debug table and map, unless it is retained (retention wins). Every other attribute is accepted and ignored, as CODESYS does. Not yet: `qualified_only` on a VAR_GLOBAL list (a top-level list has no name to qualify with) and on a library's enumerations (the manifest does not carry attributes) |
| Inline C++ | Supported | Via `{external ...}` pragma blocks |
| Inline function calls | Supported | Via `{call ...}` pragma |
| Global constants (`-D`) | Supported | CLI `-D NAME=VALUE`, emits `constexpr` |
| Dynamic memory | Supported | `__NEW(type)`, `__DELETE(ptr)` |
| POINTER TO | Supported | Full pointer type with dereference; `POINTER TO <FB>` from `ADR()` dispatches methods virtually |
| Typed literals | Supported | `INT#5`, `DINT#42`, `REAL#3.14` |
| STRUCT EXTENDS (CODESYS) | Supported | `TYPE D EXTENDS B : STRUCT ... END_STRUCT END_TYPE`: D holds B's members first, then its own; both sets of initial values apply; an initializer names either. A `REFERENCE TO` / `REF_TO` B may refer to a D variable. A D value is not assigned to a B variable (the CODESYS help defines no such conversion). A library carries it (manifest `extends`, inherited members first in `fields`) |
| `__ISVALIDREF` | Supported | CODESYS: TRUE when a `REFERENCE TO` variable is bound. Other operands are refused (compare a `REF_TO` or `POINTER` with `NULL` / 0) |
| `__QUERYINTERFACE`, `__QUERYPOINTER` | Supported | CODESYS: from an interface variable or an instance of a block implementing an interface, set an interface variable (as `?=`) or a `POINTER` variable to the instance; TRUE on success. Either may be an array element (`kin[i]`), a member or a dereferenced pointer. Every interface is queryable; `EXTENDS __SYSTEM.IQueryInterface` is accepted and adds nothing |
| `__VARINFO` | Supported | CODESYS variable information; yields `__SYSTEM.VAR_INFO`. `Area` is always -1 and `BitAddress` 0 — OpenPLC has no device memory-area numbering |
| Generic parameters | Supported | `ANY`, `ANY_INT`, … on `VAR_INPUT` of a FUNCTION, FUNCTION_BLOCK or METHOD. Takes an elementary type, an array, an enumeration or a structure: the class names the composite (`TYPE_ARRAY`, `TYPE_ENUM`, `TYPE_USERDEF`). A structure also arrives with `TYPEDESC`, its member layout. Descriptor type `__SYSTEM.AnyType`, usable as an array element to carry arguments of mixed type |
| Instance paths | Supported | Vendor extension, not IEC 61131-3 (which has VAR_ACCESS, not implemented). See below |

### Instance paths (vendor extension)

A POU (or a method) marked `{attribute 'instance_paths'}` may read and write the variables of the program instances
declared in the compilation's CONFIGURATIONs, and the globals, without VAR_ACCESS or VAR_EXTERNAL:

| Form | Example |
|------|---------|
| Short | `instance0.Main.Run`, `instance0.Main.Pos.y`, `instance0.Main.Levels[2]` |
| Long | `Config0.Res0.instance0.Main.Run` |
| Configuration global | `gCount` or `Config0.gCount` |
| Top-level global | `GVL.Output1` (as in any POU) |

- Names are case-insensitive. A local variable, a member (own or inherited) or a result variable of the same name
  takes precedence over an instance or a configuration name.
- An instance path reaches the program's VAR, VAR_INPUT and VAR_OUTPUT variables. Program types come from the
  PROGRAM declarations; a PROGRAM with variable blocks and no body is enough.
- Errors: an unknown instance, resource or configuration global; a program type that is not the instance's
  (`INSTANCE0 is an instance of 'MIXER', not 'MAIN'.`); a short form whose instance is declared in more than one
  resource, or a bare configuration global declared in more than one configuration (use the long form); an unknown
  variable or field; a variable in another block type; a write to a CONSTANT; a bit index beyond the value's width; a
  call through an instance path (`instance0.Main.t(...)`); a call of a function block instance that is a
  configuration global.
- Library types along a path (structure fields, aliases, arrays of constant bounds) resolve through the library's
  archive, as do the members of library function blocks (`instance0.Main.T1.Q`).
- In a POU without the attribute, nothing changes: `inst.Prog.Var` is an undeclared variable and `Prog.Var` reports
  that program members cannot be accessed directly.
- Default mode: a path compiles to the program instance's member of the runtime's configuration object `g_config`
  (the object the debug table names), so only the first configuration is reachable and the instance must be
  assigned to a task; a configuration global is accessed under its lock as through a VAR_EXTERNAL (`GCOUNT.read()`,
  `GCOUNT.write(v)`, `with_lock` for a bit, a field or a composite), except by address or reference
  (ADR, REF, a function's VAR_IN_OUT), which binds its canonical value (`GCOUNT.value`).
- `externalInstancePaths` (compile option): every read becomes `strucpp::external_read<T>(id)` and every write
  `strucpp::external_write<T>(id, value)` (`iec_external.hpp`, over the host's `external_variable(id)` and
  `external_store(id, value)`, since the unit and its host share an address space); a bit write reads, merges and
  writes the whole value. `id` is dense per distinct canonical path, listed in the compile result's
  `instancePaths` (`id`, `kind`, `path`, `type`, `maxLength`, `read`, `written`). The programs, the configuration and
  the non-CONSTANT globals are not emitted, nor is library code that only they reach, and no debug table is
  generated. A path must end at an elementary, STRING or WSTRING value, with constant indices only, must resolve to a
  known type at every step, and may not be used by address or reference (ADR, REF, REF=, VAR_IN_OUT of a function or
  function block, REFERENCE TO) or bound to an output (`=>`). Unmarked POUs may not use the non-CONSTANT top-level
  globals, no POU may call a function block instance the host owns, and only programs may declare VAR_EXTERNAL.

## Not Yet Implemented

| Feature | Notes |
|---------|-------|
| UNION | CODESYS union type |
| ACTION blocks | Named action blocks |
| TRY/CATCH/FINALLY | Exception handling |
| Generics | Parameterized types |
