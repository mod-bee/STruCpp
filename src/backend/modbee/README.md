# The `modbee` C++ writer

`compile(source, { target: 'modbee' })` writes C++ for ModBee's controllers instead of the IECVar classes of
`codegen.ts`. Parser, AST builder, semantic analysis and type checking are shared; only this last stage differs.
The rules are in modbee-plc's `runtime/mcu/docs/LEAN-RUNTIME-DESIGN.md` section 6.1 ("lean" there is the design's
working name only). The row tests in modbee-plc's `ide/tests/cxx` (backend `modbee`) are the measure.

## What it writes

- `modbee_plc.h` (fixed, `src/runtime/modbee/`): `plc::Ctx`, `plc::Services`, the elementary types, the checks
  (divide by zero, bounds, null), the loop point, shifts and conversions with ModBee's results, and the helper
  prototypes. No `std::`, no exceptions, no heap.
- `program.h`: every TYPE as a plain struct, enum or alias; every PROGRAM and FUNCTION_BLOCK as a plain `struct` of
  its variables; `struct Image`, the data image (`ctx.ram`): the %I, %Q, %M areas (bytes 0x00, 0x40, 0x80, as
  ModBee's image), then the globals and the program instances from 0x100.
- `program.cpp`: `void NAME__body(plc::Ctx&, NAME&)` per program and block, `R NAME(plc::Ctx&, args...)` per
  function, `NAME__init(...)` for initial values, `task_N(plc::Ctx&)` per task, and the leaf table (path, offset,
  size, type) the IDE and the row harness read.
- Only when a block has FB_Exit or FB_Reinit: `image_exit` and `image_reinit`, in the link slots after `image_init`,
  with a `NAME__exit`/`NAME__reinit` per block and program that holds one. `ctx.starting` gives FB_Init its first two
  inputs.

## Data formats (the VM's image, so watch and force work unchanged)

| IEC                                   | C++                                                             |
| ------------------------------------- | --------------------------------------------------------------- |
| BOOL                                  | `uint8_t` 0/1                                                   |
| SINT..LINT, USINT..ULINT, BYTE..LWORD | `int8_t`..`uint64_t`                                            |
| REAL, LREAL                           | `float`, `double`                                               |
| TIME, LTIME, TOD, DT                  | `int64_t` nanoseconds (TOD since midnight, DT since 1970-01-01) |
| CHAR, WCHAR                           | `uint8_t` (Windows-1252), `uint16_t` (UTF-16)                   |
| DATE                                  | `int64_t` days since 1970-01-01; LDATE `int64_t` nanoseconds    |
| STRING(n)                             | `char[n+1]`, zero-terminated, Windows-1252                      |
| ARRAY                                 | `plc::Arr<T, lo, hi>` (plain array inside; index checked)       |

## Order of work

1. Elementary types, globals, PROGRAM, FUNCTION, FUNCTION_BLOCK (no OOP), all statements and expressions, checks,
   loop points, located variables, tasks; the harness backend. Measure the rows.
2. Strings and the standard functions: helpers ported from ModBee's VM (`runtime/mcu/lib/plcvm/src/vm.cpp`).
3. Arrays and structures in full (initialisers, assignment, ARRAY[*]), enumerations, subranges.
4. References and pointers (REF_TO, REFERENCE TO, POINTER TO, ADR, ^).
5. OOP: methods, EXTENDS, IMPLEMENTS, interfaces, properties, through the 16-bit type number and `ctx.vt`.
6. Located rows (VAR_CONFIG, %I\*, relative locations), then whatever rows remain.
