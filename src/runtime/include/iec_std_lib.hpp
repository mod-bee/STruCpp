// SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception
// Copyright (c) 2025 Autonomy®
// This file is part of the STruC++ Runtime Library and is covered by the
// STruC++ Runtime Library Exception. See COPYING.RUNTIME for details.
/**
 * STruC++ Runtime - IEC Standard Library
 *
 * This header provides the standard IEC 61131-3 functions and utilities.
 * Functions are implemented as C++ templates with IEC type constraints
 * for type safety and compliance with IEC 61131-3 type system.
 *
 * Type constraints follow IEC 61131-3 ANY type hierarchy:
 * - ANY_NUM: Numeric types (integers + reals)
 * - ANY_INT: Integer types (signed + unsigned)
 * - ANY_REAL: Floating point types (REAL, LREAL)
 * - ANY_BIT: Bit string types (BOOL, BYTE, WORD, DWORD, LWORD)
 * - ANY_ELEMENTARY: All elementary types
 * - ANY_MAGNITUDE: Numeric + time types
 */

#pragma once

#include "iec_var.hpp"
#include "iec_traits.hpp"
#include "iec_retain.hpp"
#include "iec_ptr.hpp"
#include "iec_any.hpp"
// `__VARINFO(x)` yields one of these; codegen emits a single
// `#include "iec_std_lib.hpp"`, so it can only be found through this chain.
#include "iec_varinfo.hpp"
#include "iec_string.hpp"
#include "iec_wstring.hpp"
// Enumerated types, for the same reason as the temporal headers below: codegen
// emits one `#include "iec_std_lib.hpp"`, so EQ and NE on an enumeration
// (IEC 61131-3 Table 38) can only be found through this chain.
#include "iec_enum.hpp"
// IEC 61131-3 temporal types — pulled in here so the standard
// library entry point exposes every standard function (`ADD_TIME`,
// `ADD_DATE`, `ADD_DT`, `ADD_TOD`, `CONCAT_DATE_TOD`, etc.) without
// the caller having to chase the right per-type header.  `codegen.ts`
// emits a single `#include "iec_std_lib.hpp"` into every
// generated.hpp, so the only way a generated POU using TIME or
// calendar arithmetic can resolve those symbols is through this
// transitive chain.  Header guards make each include idempotent.
#include "iec_time.hpp"
#include "iec_date.hpp"
#include "iec_dt.hpp"
#include "iec_tod.hpp"
#include <cmath>
#if defined(__wasi__) || defined(__linux__)
#include <time.h>
#else
#include <chrono>
#endif
#include <cstddef>
#include <cstdlib>
#include <cstring>
#include <type_traits>

// Undefine AVR `<time.h>` macros that collide with common IEC
// identifiers.  `<chrono>` above pulls in `<ctime>` → `<time.h>`,
// and AVR-libc's `time.h` defines a handful of all-caps duration /
// epoch constants that would silently rewrite a user's similarly-
// named variable into a numeric literal before the C++ parser sees
// it.  The collisions surface as cryptic `expected unqualified-id
// before numeric constant` errors on lines like
// `IEC_TIME ONE_HOUR;`.
//
// Same pattern as the `#undef OVERFLOW` codegen emits into every
// `generated.hpp` to neutralise `<math.h>`'s SVID error code.
// Header guards make each include idempotent, so doing the undef
// right after the time-family includes is fine: any later include
// of `<time.h>` directly would re-define the macros, but no
// strucpp-side header does that.
#undef ONE_HOUR
#undef ONE_DEGREE
#undef ONE_DAY
#undef UNIX_OFFSET
#undef NTP_OFFSET

namespace strucpp {

// =============================================================================
// Base Classes for Runtime
// =============================================================================

// Forward-declared for the two RESERVED vtable slots below. The type no longer
// exists as a definition anywhere — retained leaves are listed project-wide in
// generated_debug.cpp's `retain_vars[]` (see iec_retain.hpp) — but the
// declaration has to stay so the slots keep their signatures and positions.
struct RetainVarInfo;

/**
 * Base class for all program instances.
 * Provides the interface for the runtime scheduler.
 */
struct ProgramBase {
    virtual ~ProgramBase() = default;

    /** Execute one cycle of the program */
    virtual void run() = 0;

    /** One run of a program another POU calls by name (CODESYS, TwinCAT:
     *  `Prg(in := 1, out => x)`), as a block's call is written. Not virtual:
     *  the vtable stays as the runtimes mirror it. */
    void operator()() { run(); }

    // RESERVED vtable slots 2 and 3, formerly the per-program retain
    // descriptor table. Retained leaves now live in one project-wide
    // `retain_vars[]` addressed by debug-table (arr, elem) — see
    // iec_retain.hpp for why offsets could not work — so generated code no
    // longer overrides these and nothing calls them.
    //
    // They are KEPT, not deleted. The OpenPLC v4 runtime mirrors this vtable
    // by position (core/src/lib/strucpp_abi.hpp) to dispatch run() across a
    // .so boundary; removing a slot would shift every slot after it and
    // mis-dispatch run() for any program built against a different version.
    // Same reasoning as the dead sync_in / sync_out slots below.
    virtual const RetainVarInfo* getRetainVars() const { return nullptr; }
    virtual size_t getRetainCount() const { return 0; }

    // -------------------------------------------------------------------------
    // Threaded-runtime hooks (appended at the end of the vtable so run() stays
    // at slot 1 -- a runtime that predates these still works, it just never
    // calls them). No-ops by default; generated code overrides them ONLY when
    // compiled with STRUCPP_THREADED. The OpenPLC threaded runtime calls
    // sync_in() before run() and sync_out() after, around a per-task private
    // working copy of this program's VAR_EXTERNAL globals (so task bodies run
    // without holding a global lock). located_range() reports this program's
    // contiguous slice of the global locatedVars[] table so the runtime can
    // copy its located I/O in/out scoped to the owning task.
    // -------------------------------------------------------------------------

    /** Copy this program's VAR_EXTERNAL globals from canonical storage into
     *  its private working copies. Called by the runtime before run(). */
    virtual void sync_in() {}

    /** Commit this program's changed VAR_EXTERNAL globals from its working
     *  copies back to canonical storage. Called by the runtime after run(). */
    virtual void sync_out() {}

    /** Report this program's slice [offset, offset+count) of the project-wide
     *  locatedVars[] table. count == 0 means the program has no located I/O. */
    virtual void located_range(uint32_t* offset, uint32_t* count) const {
        *offset = 0;
        *count = 0;
    }
};

/**
 * Task instance descriptor.
 * Describes a task's scheduling properties and associated program instances.
 */
struct TaskInstance {
    const char* name;           ///< Task name
    int64_t interval_ns;        ///< Execution interval in nanoseconds (0 = event-driven)
    int32_t priority;           ///< Task priority (higher = more important)
    ProgramBase** programs;     ///< Array of program instances for this task
    size_t program_count;       ///< Number of programs in this task

    TaskInstance() noexcept
        : name(nullptr), interval_ns(0), priority(0), programs(nullptr), program_count(0) {}

    TaskInstance(const char* n, int64_t interval, int32_t prio,
                 ProgramBase** progs, size_t count) noexcept
        : name(n), interval_ns(interval), priority(prio), programs(progs), program_count(count) {}
};

/**
 * Resource instance descriptor.
 * Describes a resource (processor) and its associated tasks.
 */
struct ResourceInstance {
    const char* name;           ///< Resource name
    const char* processor;      ///< Processor type (from ON clause)
    TaskInstance* tasks;        ///< Array of tasks in this resource
    size_t task_count;          ///< Number of tasks

    ResourceInstance() noexcept
        : name(nullptr), processor(nullptr), tasks(nullptr), task_count(0) {}

    ResourceInstance(const char* n, const char* proc,
                     TaskInstance* t, size_t count) noexcept
        : name(n), processor(proc), tasks(t), task_count(count) {}
};

/**
 * Base class for configuration instances.
 * Provides the interface for the runtime to access project structure.
 */
struct ConfigurationInstance {
    virtual ~ConfigurationInstance() = default;

    /** Get configuration name */
    virtual const char* get_name() const = 0;

    /** Get array of resources */
    virtual ResourceInstance* get_resources() = 0;

    /** Get number of resources */
    virtual size_t get_resource_count() const = 0;
};

// =============================================================================
// BOOL AND / OR / XOR over two evaluated operands (no short-circuit), without
// the bitwise-on-bool warning `a & b` raises on bool operands.
// =============================================================================

inline constexpr bool iec_bool_and(bool a, bool b) noexcept { return a && b; }
inline constexpr bool iec_bool_or(bool a, bool b) noexcept { return a || b; }
inline constexpr bool iec_bool_xor(bool a, bool b) noexcept { return a != b; }

// =============================================================================
// Numeric Functions (ANY_NUM -> ANY_NUM, or ANY_REAL -> ANY_REAL)
// =============================================================================

/**
 * ABS - Absolute value
 * Input: ANY_NUM, Output: ANY_NUM (same type)
 */
namespace detail {
// Tag dispatch instead of `if constexpr`: the runtime is C++14 (see the header
// banner). Each overload is the branch that C++17 would have discarded.
template<typename T, typename V>
inline T iec_abs_impl(T value, V v, std::true_type /*floating*/, std::false_type) noexcept {
    (void)value;
    return T(std::abs(v));
}
template<typename T, typename V>
inline T iec_abs_impl(T value, V v, std::false_type, std::true_type /*signed*/) noexcept {
    (void)value;
    return T(v < 0 ? -v : v);
}
template<typename T, typename V>
inline T iec_abs_impl(T value, V, std::false_type, std::false_type /*unsigned*/) noexcept {
    return value;
}
}  // namespace detail

template<typename T, enable_if_any_num<T> = 0>
inline T ABS(T value) noexcept {
    auto v = iec_unwrap(value);
    using V = decltype(v);
    return detail::iec_abs_impl(
        value, v,
        std::integral_constant<bool, std::is_floating_point<V>::value>{},
        std::integral_constant<bool, !std::is_floating_point<V>::value && std::is_signed<V>::value>{});
}

/**
 * Arithmetic type for the math of an ANY_REAL value: float for REAL, double for
 * LREAL, so REAL functions compute in single precision (IEC 61131-3).
 */
template<typename T>
using iec_real_math_t = typename std::conditional<
    std::is_same<iec_underlying_type_t<typename std::decay<T>::type>, float>::value,
    float, double>::type;

/**
 * SQRT - Square root
 * Input: ANY_REAL, Output: ANY_REAL (same type)
 */
template<typename T, enable_if_any_real<T> = 0>
inline T SQRT(T value) noexcept {
    return T(std::sqrt(static_cast<iec_real_math_t<T>>(iec_unwrap(value))));
}

/**
 * LN - Natural logarithm
 * Input: ANY_REAL, Output: ANY_REAL (same type)
 */
template<typename T, enable_if_any_real<T> = 0>
inline T LN(T value) noexcept {
    return T(std::log(static_cast<iec_real_math_t<T>>(iec_unwrap(value))));
}

/**
 * LOG - Base-10 logarithm
 * Input: ANY_REAL, Output: ANY_REAL (same type)
 */
template<typename T, enable_if_any_real<T> = 0>
inline T LOG(T value) noexcept {
    return T(std::log10(static_cast<iec_real_math_t<T>>(iec_unwrap(value))));
}

/**
 * EXP - Exponential (e^x)
 * Input: ANY_REAL, Output: ANY_REAL (same type)
 */
template<typename T, enable_if_any_real<T> = 0>
inline T EXP(T value) noexcept {
    return T(std::exp(static_cast<iec_real_math_t<T>>(iec_unwrap(value))));
}

/**
 * EXPT - Exponentiation (base^exponent)
 * Input: ANY_REAL, Output: ANY_REAL (same type)
 */
template<typename T, enable_if_any_real<T> = 0>
inline T EXPT(T base, T exponent) noexcept {
    return T(std::pow(static_cast<iec_real_math_t<T>>(iec_unwrap(base)), static_cast<iec_real_math_t<T>>(iec_unwrap(exponent))));
}

// Mixed-type EXPT: allows e.g. EXPT(INT, REAL) → returns LREAL
template<typename T1, typename T2,
         typename = std::enable_if_t<!std::is_same<std::decay_t<T1>, std::decay_t<T2>>::value>>
inline IEC_LREAL EXPT(T1 base, T2 exponent) noexcept {
    return IEC_LREAL(std::pow(static_cast<double>(iec_unwrap(base)), static_cast<double>(iec_unwrap(exponent))));
}

// Same-type EXPT for non-REAL types (CODESYS extension: EXPT(INT, INT))
template<typename T,
    std::enable_if_t<(is_any_int_v<T> || is_any_bit_v<T>) && !is_any_real_v<T>, int> = 0>
inline IEC_LREAL EXPT(T base, T exponent) noexcept {
    return IEC_LREAL(std::pow(static_cast<double>(iec_unwrap(base)), static_cast<double>(iec_unwrap(exponent))));
}

// =============================================================================
// Trigonometric Functions (ANY_REAL -> ANY_REAL)
// =============================================================================

/**
 * SIN - Sine
 * Input: ANY_REAL (radians), Output: ANY_REAL
 */
template<typename T, enable_if_any_real<T> = 0>
inline T SIN(T value) noexcept {
    return T(std::sin(static_cast<iec_real_math_t<T>>(iec_unwrap(value))));
}

/**
 * COS - Cosine
 * Input: ANY_REAL (radians), Output: ANY_REAL
 */
template<typename T, enable_if_any_real<T> = 0>
inline T COS(T value) noexcept {
    return T(std::cos(static_cast<iec_real_math_t<T>>(iec_unwrap(value))));
}

/**
 * TAN - Tangent
 * Input: ANY_REAL (radians), Output: ANY_REAL
 */
template<typename T, enable_if_any_real<T> = 0>
inline T TAN(T value) noexcept {
    return T(std::tan(static_cast<iec_real_math_t<T>>(iec_unwrap(value))));
}

/**
 * ASIN - Arc sine
 * Input: ANY_REAL, Output: ANY_REAL (radians)
 */
template<typename T, enable_if_any_real<T> = 0>
inline T ASIN(T value) noexcept {
    return T(std::asin(static_cast<iec_real_math_t<T>>(iec_unwrap(value))));
}

/**
 * ACOS - Arc cosine
 * Input: ANY_REAL, Output: ANY_REAL (radians)
 */
template<typename T, enable_if_any_real<T> = 0>
inline T ACOS(T value) noexcept {
    return T(std::acos(static_cast<iec_real_math_t<T>>(iec_unwrap(value))));
}

/**
 * ATAN - Arc tangent
 * Input: ANY_REAL, Output: ANY_REAL (radians)
 */
template<typename T, enable_if_any_real<T> = 0>
inline T ATAN(T value) noexcept {
    return T(std::atan(static_cast<iec_real_math_t<T>>(iec_unwrap(value))));
}

/**
 * ATAN2 - Arc tangent of y/x (two-argument form)
 * Input: ANY_REAL, Output: ANY_REAL (radians between -PI and PI)
 */
template<typename T, enable_if_any_real<T> = 0>
inline T ATAN2(T y, T x) noexcept {
    return T(std::atan2(static_cast<iec_real_math_t<T>>(iec_unwrap(y)), static_cast<iec_real_math_t<T>>(iec_unwrap(x))));
}

/**
 * TRUNC - Truncate toward zero
 * Input: ANY_REAL, Output: DINT (integer part)
 */
template<typename T, enable_if_any_real<T> = 0>
inline IEC_DINT TRUNC(T value) noexcept {
    return IEC_DINT(static_cast<DINT_t>(std::trunc(static_cast<double>(iec_unwrap(value)))));
}

/**
 * ROUND - Round to nearest integer
 * Input: ANY_REAL, Output: ANY_REAL
 * Rounds half away from zero (banker's rounding not used)
 */
template<typename T, enable_if_any_real<T> = 0>
inline T ROUND(T value) noexcept {
    return T(std::round(static_cast<iec_real_math_t<T>>(iec_unwrap(value))));
}

// =============================================================================
// Selection Functions (ANY_ELEMENTARY for comparisons)
// =============================================================================

/**
 * SEL - Binary selection
 * Input: BOOL selector, ANY values, Output: ANY (same type as inputs)
 * Returns in1 if g is FALSE, in0 if g is TRUE
 */
template<typename T>
inline T SEL(IEC_BOOL g, T in0, T in1) noexcept {
    return iec_unwrap(g) ? in1 : in0;
}

/**
 * MAX - Maximum of two values
 * Input: ANY_ELEMENTARY, Output: ANY_ELEMENTARY (same type)
 */
template<typename T, enable_if_any_elementary<T> = 0>
inline T MAX(T a, T b) noexcept {
    return iec_unwrap(a) > iec_unwrap(b) ? a : b;
}

/**
 * MIN - Minimum of two values
 * Input: ANY_ELEMENTARY, Output: ANY_ELEMENTARY (same type)
 */
template<typename T, enable_if_any_elementary<T> = 0>
inline T MIN(T a, T b) noexcept {
    return iec_unwrap(a) < iec_unwrap(b) ? a : b;
}

/**
 * LIMIT - Limit value to range [mn, mx]: MIN(MAX(IN, MN), MX), also when MN > MX
 * Input: ANY_ELEMENTARY, Output: ANY_ELEMENTARY (same type)
 *
 * IEC 61131-3 table 24: OUT := MIN(MAX(IN, MN), MX), so MX wins when
 * MN > MX.
 */
template<typename T, enable_if_any_elementary<T> = 0>
inline T LIMIT(T mn, T in, T mx) noexcept {
    T low = iec_unwrap(in) < iec_unwrap(mn) ? mn : in;
    return iec_unwrap(low) > iec_unwrap(mx) ? mx : low;
}

// Mixed-type MIN/MAX/LIMIT/SEL overloads (OSCAT mixes e.g. INT with DINT).
// Numbers only: strings have their own MAX, MIN and LIMIT in iec_string.hpp,
// and a string here would be ambiguous with them.
template<typename... Ts> struct iec_all_unwrap_numeric : std::true_type {};
template<typename T, typename... Ts> struct iec_all_unwrap_numeric<T, Ts...>
    : std::integral_constant<bool,
          (std::is_arithmetic<std::decay_t<decltype(iec_unwrap(std::declval<T>()))>>::value ||
           std::is_enum<std::decay_t<decltype(iec_unwrap(std::declval<T>()))>>::value) &&
              iec_all_unwrap_numeric<Ts...>::value> {};

template<typename T, typename U,
    std::enable_if_t<!std::is_same<std::decay_t<T>, std::decay_t<U>>::value &&
                         iec_all_unwrap_numeric<T, U>::value, int> = 0>
inline auto MAX(T a, U b) noexcept {
    using CT = std::common_type_t<decltype(iec_unwrap(a)), decltype(iec_unwrap(b))>;
    auto va = static_cast<CT>(iec_unwrap(a));
    auto vb = static_cast<CT>(iec_unwrap(b));
    return va > vb ? va : vb;
}

template<typename T, typename U,
    std::enable_if_t<!std::is_same<std::decay_t<T>, std::decay_t<U>>::value &&
                         iec_all_unwrap_numeric<T, U>::value, int> = 0>
inline auto MIN(T a, U b) noexcept {
    using CT = std::common_type_t<decltype(iec_unwrap(a)), decltype(iec_unwrap(b))>;
    auto va = static_cast<CT>(iec_unwrap(a));
    auto vb = static_cast<CT>(iec_unwrap(b));
    return va < vb ? va : vb;
}

template<typename T1, typename T2, typename T3>
inline auto LIMIT(T1 mn, T2 in, T3 mx) noexcept
    -> std::enable_if_t<
        !(std::is_same<std::decay_t<T1>, std::decay_t<T2>>::value &&
          std::is_same<std::decay_t<T2>, std::decay_t<T3>>::value) &&
            iec_all_unwrap_numeric<T1, T2, T3>::value,
        std::common_type_t<decltype(iec_unwrap(mn)), decltype(iec_unwrap(in)), decltype(iec_unwrap(mx))>> {
    using CT = std::common_type_t<decltype(iec_unwrap(mn)), decltype(iec_unwrap(in)), decltype(iec_unwrap(mx))>;
    auto vmn = static_cast<CT>(iec_unwrap(mn));
    auto vin = static_cast<CT>(iec_unwrap(in));
    auto vmx = static_cast<CT>(iec_unwrap(mx));
    CT low = vin < vmn ? vmn : vin;
    return low > vmx ? vmx : low;
}

template<typename T, typename U,
    std::enable_if_t<!std::is_same<std::decay_t<T>, std::decay_t<U>>::value &&
                     !is_same_iec_enum_v<T, U> && !iec_mixed_sized_strings<T, U>::value &&
                     !iec_mixed_sized_wstrings<T, U>::value, int> = 0>
inline auto SEL(IEC_BOOL g, T in0, U in1) noexcept {
    using CT = std::common_type_t<decltype(iec_unwrap(in0)), decltype(iec_unwrap(in1))>;
    return iec_unwrap(g) ? static_cast<CT>(iec_unwrap(in1)) : static_cast<CT>(iec_unwrap(in0));
}

// SEL of one enumeration given in two spellings (a variable and an enumerator):
// IEC 61131-3 Table 38 admits SEL on an enumerated type.
template<typename T, typename U,
    std::enable_if_t<!std::is_same<std::decay_t<T>, std::decay_t<U>>::value &&
                     is_same_iec_enum_v<T, U>, int> = 0>
inline auto SEL(IEC_BOOL g, const T& in0, const U& in1) noexcept {
    return iec_unwrap(g) ? iec_enum_value(in1) : iec_enum_value(in0);
}

/**
 * MUX - Multiplexer (extensible — IEC 61131-3 minArgs=3, K + at least
 * two inputs).  Returns the input selected by the zero-based `k`:
 *
 *     MUX(0, A, B, C, D) == A
 *     MUX(2, A, B, C, D) == C
 *
 * The single-input terminator `MUX(k, in0)` exists only to anchor
 * the variadic recursion; callers should not invoke it directly
 * (the IEC contract requires K + ≥2 inputs).  When `k` is out of
 * range we fall through to the last input, matching the editor's
 * legacy 2-input behaviour and consistent with how CODESYS clamps
 * over-range selectors.
 */
template<typename T>
inline T MUX([[maybe_unused]] IEC_INT k, T in0) noexcept {
    return in0;
}

template<typename T, typename... Args,
         std::enable_if_t<!iec_mixed_sized_strings<T, T, Args...>::value &&
                              !iec_mixed_sized_wstrings<T, T, Args...>::value, int> = 0>
inline T MUX(IEC_INT k, T in0, T in1, Args... rest) noexcept {
    if (iec_unwrap(k) == 0) return in0;
    return MUX(IEC_INT(iec_unwrap(k) - 1), in1, rest...);
}

/** All operands of one enumeration, at least two of them spelled differently. */
template<typename... Ts>
struct iec_mux_same_enum : std::false_type {};
template<typename A, typename B>
struct iec_mux_same_enum<A, B>
    : std::integral_constant<bool, is_same_iec_enum<A, B>::value> {};
template<typename A, typename B, typename C, typename... Rest>
struct iec_mux_same_enum<A, B, C, Rest...>
    : std::integral_constant<bool, is_same_iec_enum<A, B>::value &&
                                       iec_mux_same_enum<B, C, Rest...>::value> {};

template<typename... Ts>
struct iec_all_same_type : std::true_type {};
template<typename A, typename B, typename... Rest>
struct iec_all_same_type<A, B, Rest...>
    : std::integral_constant<bool, std::is_same<std::decay_t<A>, std::decay_t<B>>::value &&
                                       iec_all_same_type<B, Rest...>::value> {};

/**
 * MUX of one enumeration given in mixed spellings — a variable and an
 * enumerator: `MUX(k, RED, c)`. IEC 61131-3 Table 38 admits MUX on an
 * enumerated type, as it does SEL. The same selection as the template above:
 * input `k`, the last one when `k` is out of range.
 */
template<typename A, typename B, typename... Rest,
         std::enable_if_t<iec_mux_same_enum<A, B, Rest...>::value &&
                              !iec_all_same_type<A, B, Rest...>::value, int> = 0>
inline iec_enum_of_t<std::decay_t<A>> MUX(IEC_INT k, const A& in0, const B& in1,
                                          const Rest&... rest) noexcept {
    using E = iec_enum_of_t<std::decay_t<A>>;
    const E in[] = {iec_enum_value(in0), iec_enum_value(in1), iec_enum_value(rest)...};
    const auto n = static_cast<decltype(iec_unwrap(k))>(sizeof...(Rest) + 2);
    const auto i = iec_unwrap(k);
    return (i >= 0 && i < n) ? in[i] : in[n - 1];
}

/**
 * The value of a data type with named values as its base type: IEC 61131-3
 * Ed.3 6.4.4.3 makes those values the base type's, so a standard function that
 * takes the base type (MAX, LIMIT, ADD, …) takes them. Codegen passes such an
 * argument through this for every standard function but SEL, MUX, EQ and NE,
 * which take the type itself (Table 38).
 */
template<typename T,
         std::enable_if_t<is_iec_named_values<iec_enum_of_t<std::decay_t<T>>>::value, int> = 0>
inline IECVar<typename std::underlying_type<iec_enum_of_t<std::decay_t<T>>>::type>
iec_named_base(const T& v) noexcept {
    using U = typename std::underlying_type<iec_enum_of_t<std::decay_t<T>>>::type;
    return IECVar<U>(static_cast<U>(iec_enum_value(v)));
}

/** The integer value of an enumeration member: `<E>_TO_<T>(e)`, `TO_<T>(e)` (CODESYS). */
template<typename T, std::enable_if_t<is_iec_enum_operand_v<std::decay_t<T>>, int> = 0>
inline IECVar<typename std::underlying_type<iec_enum_of_t<std::decay_t<T>>>::type>
iec_enum_int(const T& v) noexcept {
    using U = typename std::underlying_type<iec_enum_of_t<std::decay_t<T>>>::type;
    return IECVar<U>(static_cast<U>(iec_enum_value(v)));
}

/** The same of what a REFERENCE TO an enumeration names. */
template<typename E, std::enable_if_t<std::is_enum<E>::value, int> = 0>
inline auto iec_enum_int(const IEC_REFERENCE_TO<E>& r) noexcept
    -> decltype(iec_enum_int(IEC_ENUM_Value<E>(r.get()))) {
    return iec_enum_int(IEC_ENUM_Value<E>(r.get()));
}

/** The member of enumeration E whose integer value is `v`: `TO_<E>(x)`, `<T>_TO_<E>(x)` (CODESYS). */
template<typename E, typename T>
inline IEC_ENUM_Value<E> iec_to_enum(const T& v) noexcept {
    return IEC_ENUM_Value<E>(static_cast<E>(iec_unwrap(v)));
}

/** A value already of the base type (a call that computed one) passes through. */
template<typename T, std::enable_if_t<!is_iec_enum_operand_v<std::decay_t<T>>, int> = 0>
inline const T& iec_named_base(const T& v) noexcept {
    return v;
}

// =============================================================================
// Comparison Functions (ANY_ELEMENTARY -> BOOL)
// =============================================================================

// Comparison operators take two arguments deduced independently — that way
// `LE(real_var, 0.0)` (where the literal is double / IEC_LREAL) and
// `EQ(my_int, 0)` (where the literal is int / IEC_INT) both type-check
// without forcing the caller to wrap every literal in a cast. Each side
// only has to land on an IEC elementary type after `iec_unwrap`; the
// comparison itself uses C++'s usual arithmetic conversions to find a
// common type.
//
// CONVERSION SEMANTICS — read this before writing cross-sign tests:
// Mixing signed and unsigned operands follows C++'s usual arithmetic
// conversions, not an IEC rule.
//
//   - When the unsigned operand has *lower* integer rank than `int`
//     (IEC_USINT, IEC_UINT — uint8/uint16), both sides are promoted to
//     `int` and the compare happens in signed land. No wrap.
//
//   - When the unsigned operand has rank >= `int` (IEC_UDINT, IEC_ULINT —
//     uint32/uint64) the signed operand converts to the unsigned type
//     and a negative value wraps to a large unsigned. So
//     `EQ(IEC_UDINT(0xFFFFFFFFu), -1)` is TRUE because -1 becomes
//     0xFFFFFFFF before the compare.
//
// STruC++ does not insert extra guards: IEC 61131-3 doesn't define
// cross-sign-class comparison, and we want the generated C++ to behave
// predictably under standard rules. If a project needs sign-strict
// comparisons, cast both sides to the same type before calling
// EQ/NE/LT/LE/GT/GE.
template<typename A, typename B>
using enable_if_two_elementary = std::enable_if_t<
    is_any_elementary_v<iec_underlying_type_t<std::decay_t<A>>> &&
        is_any_elementary_v<iec_underlying_type_t<std::decay_t<B>>>,
    int>;

/**
 * GT - Greater than
 * Input: ANY_ELEMENTARY, Output: BOOL
 */
template<typename A, typename B, enable_if_two_elementary<A, B> = 0>
inline IEC_BOOL GT(A a, B b) noexcept {
    return IEC_BOOL(iec_unwrap(a) > iec_unwrap(b));
}

/**
 * GE - Greater than or equal
 * Input: ANY_ELEMENTARY, Output: BOOL
 */
template<typename A, typename B, enable_if_two_elementary<A, B> = 0>
inline IEC_BOOL GE(A a, B b) noexcept {
    return IEC_BOOL(iec_unwrap(a) >= iec_unwrap(b));
}

/**
 * EQ - Equal
 * Input: ANY_ELEMENTARY, Output: BOOL
 */
template<typename A, typename B, enable_if_two_elementary<A, B> = 0>
inline IEC_BOOL EQ(A a, B b) noexcept {
    return IEC_BOOL(iec_unwrap(a) == iec_unwrap(b));
}

// -----------------------------------------------------------------------------
// EQ and NE on an enumerated data type — IEC 61131-3 Ed 3 §6.6.2.5.14 Table 38
// -----------------------------------------------------------------------------
//
// An enumeration is ANY_DERIVED (§6.4.3 rule 3), so it cannot satisfy the
// comparison constraint above, whose inputs are ANY_ELEMENTARY (Table 33).
// Table 38 is the separate provision that admits it, for four functions only:
// SEL, MUX, EQ and NE.
//
// Without these overloads the two spellings of one Table 38 function disagree:
// `q = GOOD` compiles, `EQ(q, GOOD)` does not. An FBD box has no symbol form,
// so an enumeration could not be compared graphically at all, which §8.1.2
// requires.
//
// GT, GE, LT and LE are deliberately absent: Table 38 omits them, and §6.4.4.2
// lets two enumerations share enumerator names, so an ordering would mean
// nothing. They keep failing to compile.
template<typename A, typename B>
using enable_if_two_same_enum = std::enable_if_t<is_same_iec_enum_v<A, B>, int>;

template<typename A, typename B, enable_if_two_same_enum<A, B> = 0>
inline IEC_BOOL EQ(const A& a, const B& b) noexcept {
    return IEC_BOOL(iec_enum_value(a) == iec_enum_value(b));
}

/** Extensible, as Table 33 feature 3 is: OUT := (IN1=IN2) & (IN2=IN3) & … */
template<typename A, typename B, typename C, typename... Rest,
         enable_if_two_same_enum<A, B> = 0>
inline IEC_BOOL EQ(const A& a, const B& b, const C& c, const Rest&... rest) noexcept {
    if (!(iec_enum_value(a) == iec_enum_value(b))) return IEC_BOOL(false);
    return EQ(b, c, rest...);
}

/** NE is non-extensible — Table 33 feature 6 takes exactly two operands. */
template<typename A, typename B, enable_if_two_same_enum<A, B> = 0>
inline IEC_BOOL NE(const A& a, const B& b) noexcept {
    return IEC_BOOL(iec_enum_value(a) != iec_enum_value(b));
}

/**
 * LE - Less than or equal
 * Input: ANY_ELEMENTARY, Output: BOOL
 */
template<typename A, typename B, enable_if_two_elementary<A, B> = 0>
inline IEC_BOOL LE(A a, B b) noexcept {
    return IEC_BOOL(iec_unwrap(a) <= iec_unwrap(b));
}

/**
 * LT - Less than
 * Input: ANY_ELEMENTARY, Output: BOOL
 */
template<typename A, typename B, enable_if_two_elementary<A, B> = 0>
inline IEC_BOOL LT(A a, B b) noexcept {
    return IEC_BOOL(iec_unwrap(a) < iec_unwrap(b));
}

/**
 * NE - Not equal
 * Input: ANY_ELEMENTARY, Output: BOOL
 */
template<typename A, typename B, enable_if_two_elementary<A, B> = 0>
inline IEC_BOOL NE(A a, B b) noexcept {
    return IEC_BOOL(iec_unwrap(a) != iec_unwrap(b));
}

// ---------------------------------------------------------------------------
// Variadic chain forms for GT / GE / EQ / LE / LT / NE
// ---------------------------------------------------------------------------
//
// IEC 61131-3 defines the comparison functions as extensible:
// `GT(a, b, c)` means `(a > b) AND (b > c)`.  These overloads
// implement the chain semantic and live alongside the binary forms
// above so the codegen can emit the same C++ name for any arity.
//
// Same heterogeneous-type signature as the binary forms — every
// adjacent pair goes through `iec_unwrap` independently so mixed
// IECVar / underlying types compare cleanly.

template<typename A, typename B, typename C, typename... Rest,
         enable_if_two_elementary<A, B> = 0>
inline IEC_BOOL GT(A a, B b, C c, Rest... rest) noexcept {
    if (!(iec_unwrap(a) > iec_unwrap(b))) return IEC_BOOL(false);
    return GT(b, c, rest...);
}

template<typename A, typename B, typename C, typename... Rest,
         enable_if_two_elementary<A, B> = 0>
inline IEC_BOOL GE(A a, B b, C c, Rest... rest) noexcept {
    if (!(iec_unwrap(a) >= iec_unwrap(b))) return IEC_BOOL(false);
    return GE(b, c, rest...);
}

template<typename A, typename B, typename C, typename... Rest,
         enable_if_two_elementary<A, B> = 0>
inline IEC_BOOL EQ(A a, B b, C c, Rest... rest) noexcept {
    if (!(iec_unwrap(a) == iec_unwrap(b))) return IEC_BOOL(false);
    return EQ(b, c, rest...);
}

template<typename A, typename B, typename C, typename... Rest,
         enable_if_two_elementary<A, B> = 0>
inline IEC_BOOL LE(A a, B b, C c, Rest... rest) noexcept {
    if (!(iec_unwrap(a) <= iec_unwrap(b))) return IEC_BOOL(false);
    return LE(b, c, rest...);
}

template<typename A, typename B, typename C, typename... Rest,
         enable_if_two_elementary<A, B> = 0>
inline IEC_BOOL LT(A a, B b, C c, Rest... rest) noexcept {
    if (!(iec_unwrap(a) < iec_unwrap(b))) return IEC_BOOL(false);
    return LT(b, c, rest...);
}

template<typename A, typename B, typename C, typename... Rest,
         enable_if_two_elementary<A, B> = 0>
inline IEC_BOOL NE(A a, B b, C c, Rest... rest) noexcept {
    if (!(iec_unwrap(a) != iec_unwrap(b))) return IEC_BOOL(false);
    return NE(b, c, rest...);
}

// =============================================================================
// Bit Shift Functions (ANY_BIT -> ANY_BIT)
// =============================================================================

/**
 * SHL - Shift left
 * Input: ANY_BIT, ANY_INT (shift count), Output: ANY_BIT
 */
template<typename T, enable_if_any_bit<T> = 0>
inline T SHL(T in, IEC_INT n) noexcept {
    auto shift = iec_unwrap(n);
    if (shift <= 0) return shift == 0 ? in : T(0);
    return T(iec_unwrap(in) << shift);
}

// Mixed-type shift count overloads (OSCAT uses various integer types for shift amount)
template<typename T, typename N,
    enable_if_any_bit<T> = 0,
    std::enable_if_t<!std::is_same<std::decay_t<N>, IEC_INT>::value, int> = 0>
inline T SHL(T in, N n) noexcept {
    auto shift = static_cast<int>(iec_unwrap(n));
    if (shift <= 0) return shift == 0 ? in : T(0);
    return T(iec_unwrap(in) << shift);
}

/**
 * SHR - Shift right
 * Input: ANY_BIT, ANY_INT (shift count), Output: ANY_BIT
 */
template<typename T, enable_if_any_bit<T> = 0>
inline T SHR(T in, IEC_INT n) noexcept {
    auto shift = iec_unwrap(n);
    if (shift <= 0) return shift == 0 ? in : T(0);
    return T(iec_unwrap(in) >> shift);
}

// Mixed-type shift count overloads
template<typename T, typename N,
    enable_if_any_bit<T> = 0,
    std::enable_if_t<!std::is_same<std::decay_t<N>, IEC_INT>::value, int> = 0>
inline T SHR(T in, N n) noexcept {
    auto shift = static_cast<int>(iec_unwrap(n));
    if (shift <= 0) return shift == 0 ? in : T(0);
    return T(iec_unwrap(in) >> shift);
}

// SHL/SHR for signed integer types (CODESYS extension, used by OSCAT)
// IEC standard restricts to ANY_BIT, but CODESYS allows ANY_INT
template<typename T, typename N,
    std::enable_if_t<is_any_int_v<T> && !is_any_bit_v<T>, int> = 0>
inline T SHL(T in, N n) noexcept {
    auto shift = static_cast<int>(iec_unwrap(n));
    if (shift <= 0) return shift == 0 ? in : T(0);
    using UT = std::make_unsigned_t<iec_underlying_type_t<T>>;
    return T(static_cast<iec_underlying_type_t<T>>(
        static_cast<UT>(iec_unwrap(in)) << shift));
}

template<typename T, typename N,
    std::enable_if_t<is_any_int_v<T> && !is_any_bit_v<T>, int> = 0>
inline T SHR(T in, N n) noexcept {
    auto shift = static_cast<int>(iec_unwrap(n));
    if (shift <= 0) return shift == 0 ? in : T(0);
    return T(iec_unwrap(in) >> shift);
}

/**
 * ROL - Rotate left
 * Input: ANY_BIT, ANY_INT (shift count), Output: ANY_BIT
 */
template<typename T, enable_if_any_bit<T> = 0>
inline T ROL(T in, IEC_INT n) noexcept {
    constexpr int bits = sizeof(iec_underlying_type_t<T>) * 8;
    auto v = iec_unwrap(in);
    auto shift = iec_unwrap(n) % bits;
    if (shift < 0) shift += bits; // IEC 61131-3: negative N reverses direction
    if (shift == 0) return in;
    return T((v << shift) | (v >> (bits - shift)));
}

// Mixed-type rotate overloads
template<typename T, typename N,
    enable_if_any_bit<T> = 0,
    std::enable_if_t<!std::is_same<std::decay_t<N>, IEC_INT>::value, int> = 0>
inline T ROL(T in, N n) noexcept {
    constexpr int bits = sizeof(iec_underlying_type_t<T>) * 8;
    auto v = iec_unwrap(in);
    auto shift = static_cast<int>(iec_unwrap(n)) % bits;
    if (shift < 0) shift += bits; // IEC 61131-3: negative N reverses direction
    if (shift == 0) return in;
    return T((v << shift) | (v >> (bits - shift)));
}

/**
 * ROR - Rotate right
 * Input: ANY_BIT, ANY_INT (shift count), Output: ANY_BIT
 */
template<typename T, enable_if_any_bit<T> = 0>
inline T ROR(T in, IEC_INT n) noexcept {
    constexpr int bits = sizeof(iec_underlying_type_t<T>) * 8;
    auto v = iec_unwrap(in);
    auto shift = iec_unwrap(n) % bits;
    if (shift < 0) shift += bits; // IEC 61131-3: negative N reverses direction
    if (shift == 0) return in;
    return T((v >> shift) | (v << (bits - shift)));
}

// Mixed-type rotate overloads
template<typename T, typename N,
    enable_if_any_bit<T> = 0,
    std::enable_if_t<!std::is_same<std::decay_t<N>, IEC_INT>::value, int> = 0>
inline T ROR(T in, N n) noexcept {
    constexpr int bits = sizeof(iec_underlying_type_t<T>) * 8;
    auto v = iec_unwrap(in);
    auto shift = static_cast<int>(iec_unwrap(n)) % bits;
    if (shift < 0) shift += bits; // IEC 61131-3: negative N reverses direction
    if (shift == 0) return in;
    return T((v >> shift) | (v << (bits - shift)));
}

// =============================================================================
// Type Conversion Functions
// =============================================================================

/**
 * Round to nearest, ties to even — IEC 61131-3's rule for REAL/LREAL to
 * integer. 2.5 gives 2, 3.5 gives 4, -2.5 gives -2.
 *
 * `std::round` rounds halves away from zero; `std::nearbyint` follows the FP
 * mode and is absent from avr-libc. Distinct from `ROUND()` above.
 */
template<typename T>
inline double iec_round_half_even(T value) noexcept {
    const double d = static_cast<double>(value);
    double r = std::floor(d + 0.5);
    // Landed exactly on a tie and rounded to an odd number: step to the even one.
    if ((r - d) == 0.5 && std::fmod(r, 2.0) != 0.0) {
        r -= 1.0;
    }
    return r;
}

/**
 * Helper: round-then-cast for REAL→integer conversions per IEC 61131-3
 */
namespace detail {
/** A whole double as int64, saturating at the ends of the range; NaN gives 0. */
inline int64_t iec_saturate_i64(double d) noexcept {
    if (d != d) return 0;
    if (d >= 9223372036854775807.0) return INT64_MAX;
    if (d <= -9223372036854775808.0) return INT64_MIN;
    return static_cast<int64_t>(d);
}
/** A whole double as the 64 bits of an integer: through the unsigned range from
 *  2^63 up (IEC 61131-3 6.6.2.5.3), as int64 below, saturating either way. */
inline uint64_t iec_whole_to_bits64(double d, bool to_unsigned) noexcept {
    if (to_unsigned && d >= 9223372036854775808.0) {
        return static_cast<uint64_t>(iec_saturate_i64(d - 9223372036854775808.0)) ^ (uint64_t(1) << 63);
    }
    return static_cast<uint64_t>(iec_saturate_i64(d));
}
/** REAL/LREAL to an integer: nearest, ties to even, as int64 (saturating;
 *  ULINT through the unsigned range), then the target's low bits. To BOOL:
 *  TRUE when not 0. */
template<typename ToVal, typename FromVal>
inline ToVal iec_float_to_int(FromVal value, std::true_type /*bool*/) noexcept {
    return static_cast<double>(value) != 0.0;
}
template<typename ToVal, typename FromVal>
inline ToVal iec_float_to_int(FromVal value, std::false_type) noexcept {
    return static_cast<ToVal>(iec_whole_to_bits64(
        iec_round_half_even(value), std::is_unsigned<ToVal>::value && sizeof(ToVal) == 8));
}
template<typename ToVal, typename FromVal>
inline ToVal iec_convert_value_impl(FromVal value, std::true_type /*round*/) noexcept {
    return iec_float_to_int<ToVal>(value, std::is_same<ToVal, bool>{});
}
template<typename ToVal, typename FromVal>
inline ToVal iec_convert_value_impl(FromVal value, std::false_type) noexcept {
    return static_cast<ToVal>(value);
}
}  // namespace detail

template<typename ToVal, typename FromVal>
inline ToVal iec_convert_value(FromVal value) noexcept {
    // IEC 61131-3: REAL/LREAL to integer types round to nearest, ties to even.
    return detail::iec_convert_value_impl<ToVal>(
        value,
        std::integral_constant<bool, std::is_floating_point<FromVal>::value &&
                                     std::is_integral<ToVal>::value>{});
}

namespace detail {
// The value a conversion starts from: the payload of an IEC wrapper, and for
// an enumeration its numeric value (the ordinal, or the declared value).
template<typename T>
inline auto iec_convert_source(const T& v) noexcept
    -> std::enable_if_t<!std::is_enum<T>::value, decltype(iec_unwrap(v))> {
    return iec_unwrap(v);
}
// A CHAR is a code from 0 to 255, whatever the signedness of C++'s char.
inline unsigned char iec_convert_source(const IECVar<char>& v) noexcept {
    return static_cast<unsigned char>(iec_unwrap(v));
}
template<typename E>
inline auto iec_convert_source(E v) noexcept
    -> std::enable_if_t<std::is_enum<E>::value, typename std::underlying_type<E>::type> {
    return static_cast<typename std::underlying_type<E>::type>(v);
}
template<typename E>
inline typename std::underlying_type<E>::type iec_convert_source(const IEC_ENUM_Value<E>& v) noexcept {
    return static_cast<typename std::underlying_type<E>::type>(v.get());
}
template<typename E>
inline typename std::underlying_type<E>::type iec_convert_source(const IEC_ENUM_Var<E>& v) noexcept {
    return static_cast<typename std::underlying_type<E>::type>(static_cast<E>(v.get()));
}
}  // namespace detail

/**
 * Generic type conversion (IECVar → IECVar)
 */
template<typename To, typename From>
inline auto CONVERT(From value) noexcept
    -> std::enable_if_t<!std::is_arithmetic<From>::value, To> {
    return To(iec_convert_value<typename To::value_type>(detail::iec_convert_source(value)));
}

/**
 * Generic type conversion (arithmetic → IECVar)
 */
template<typename To, typename From>
inline auto CONVERT(From value) noexcept
    -> std::enable_if_t<std::is_arithmetic<From>::value, To> {
    return To(iec_convert_value<typename To::value_type>(value));
}

// Specific conversion functions (aliases for clarity)
template<typename T> inline IEC_BOOL TO_BOOL(T v) noexcept { return CONVERT<IEC_BOOL>(v); }
template<typename T> inline IEC_SINT TO_SINT(T v) noexcept { return CONVERT<IEC_SINT>(v); }
template<typename T> inline IEC_INT TO_INT(T v) noexcept { return CONVERT<IEC_INT>(v); }
template<typename T> inline IEC_DINT TO_DINT(T v) noexcept { return CONVERT<IEC_DINT>(v); }
template<typename T> inline IEC_LINT TO_LINT(T v) noexcept { return CONVERT<IEC_LINT>(v); }
template<typename T> inline IEC_USINT TO_USINT(T v) noexcept { return CONVERT<IEC_USINT>(v); }
template<typename T> inline IEC_UINT TO_UINT(T v) noexcept { return CONVERT<IEC_UINT>(v); }
template<typename T> inline IEC_UDINT TO_UDINT(T v) noexcept { return CONVERT<IEC_UDINT>(v); }
template<typename T> inline IEC_ULINT TO_ULINT(T v) noexcept { return CONVERT<IEC_ULINT>(v); }
template<typename T> inline IEC_REAL TO_REAL(T v) noexcept { return CONVERT<IEC_REAL>(v); }
template<typename T> inline IEC_LREAL TO_LREAL(T v) noexcept { return CONVERT<IEC_LREAL>(v); }
template<typename T> inline IEC_BYTE TO_BYTE(T v) noexcept { return CONVERT<IEC_BYTE>(v); }
template<typename T> inline IEC_WORD TO_WORD(T v) noexcept { return CONVERT<IEC_WORD>(v); }
template<typename T> inline IEC_DWORD TO_DWORD(T v) noexcept { return CONVERT<IEC_DWORD>(v); }
template<typename T> inline IEC_LWORD TO_LWORD(T v) noexcept { return CONVERT<IEC_LWORD>(v); }

// Time/Date conversion functions
// All time types are int64_t aliases, so IEC_TIME/IEC_DATE/IEC_TOD/IEC_DT
// are all IECVar<int64_t>. We use a single template for each target type.
// These take the value ALREADY in the internal representation. Unit scaling
// for an integer argument (CODESYS: ms for TIME and TOD, seconds for DT and
// DATE, ns for the L variants) is applied by codegen, which is the only layer
// that still knows the IEC type — every temporal type is the same C++ type
// here, so `TO_TIME(ms)` and `TO_TIME(aTimeValue)` are indistinguishable at
// this point and a multiply here would corrupt one of them. See
// `TEMPORAL_CONVERSION_UNITS` in codegen.ts and DOPE-618.

template<typename T> inline IEC_TIME TO_TIME(T v) noexcept {
    return IEC_TIME(static_cast<TIME_t>(iec_unwrap(v)));
}

template<typename T> inline IEC_DATE TO_DATE(T v) noexcept {
    return IEC_DATE(static_cast<DATE_t>(iec_unwrap(v)));
}

template<typename T> inline IEC_DT TO_DT(T v) noexcept {
    return IEC_DT(static_cast<DT_t>(iec_unwrap(v)));
}

template<typename T> inline IEC_TOD TO_TOD(T v) noexcept {
    return IEC_TOD(static_cast<TOD_t>(iec_unwrap(v)));
}

// The 64-bit forms (IEC 61131-3 Table 22 1b: TO_** for every output type).
// Stored as their short forms are: LTIME, LTOD and LDT in nanoseconds, LDATE
// in days; codegen scales an integer argument (ns for all four).
template<typename T> inline IEC_LTIME TO_LTIME(T v) noexcept {
    return IEC_LTIME(static_cast<LTIME_t>(iec_unwrap(v)));
}

template<typename T> inline IEC_LDATE TO_LDATE(T v) noexcept {
    return IEC_LDATE(static_cast<LDATE_t>(iec_unwrap(v)));
}

template<typename T> inline IEC_LDT TO_LDT(T v) noexcept {
    return IEC_LDT(static_cast<LDT_t>(iec_unwrap(v)));
}

template<typename T> inline IEC_LTOD TO_LTOD(T v) noexcept {
    return IEC_LTOD(static_cast<LTOD_t>(iec_unwrap(v)));
}

// ---------------------------------------------------------------------------
// STRING -> TIME / TOD / DATE / DT parsing
//
// The frontend lowers STRING_TO_TIME / STRING_TO_TOD / STRING_TO_DATE /
// STRING_TO_DT to TO_TIME / TO_TOD / TO_DATE / TO_DT. The numeric overloads
// above treat their argument as a raw count; the string overloads below PARSE
// the textual IEC literal (used by e.g. OSCAT's TIMER_EVENT_DECODE). Formats,
// each with an optional `PREFIX#`:
//   TIME : [T#]  (<num>(d|h|m|s|ms|us|ns))+        -> nanoseconds
//   TOD  : [TOD#] HH:MM[:SS[.fff]]                 -> ns since midnight
//   DATE : [D#] YYYY-MM-DD                         -> days since 1970-01-01
//   DT   : [DT#] YYYY-MM-DD-HH:MM[:SS[.fff]]       -> ns since the Unix epoch
// Lenient and exception-free (AVR-safe); unparseable input yields 0.
namespace iec_strparse {

// Skip a leading `IDENT#` literal prefix (e.g. "T#", "TOD#") if present.
inline const char* skip_literal_prefix(const char* s) noexcept {
    for (const char* p = s; *p; ++p) {
        if (*p == '#') return p + 1;
        const char c = *p;
        const bool idish = c == '_' || (c >= '0' && c <= '9') ||
                           (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
        if (!idish) break;
    }
    return s;
}

inline int64_t parse_time_ns(const char* s) noexcept {
    s = skip_literal_prefix(s);
    int64_t total = 0;
    while (*s) {
        char* end = nullptr;
        const double val = std::strtod(s, &end);
        if (end == s) { ++s; continue; }
        s = end;
        const char u0 = (*s >= 'A' && *s <= 'Z') ? static_cast<char>(*s + 32) : *s;
        const char u1 =
            (s[0] && s[1] >= 'A' && s[1] <= 'Z') ? static_cast<char>(s[1] + 32) : s[1];
        int64_t mult = 1000000LL; // default unit: milliseconds
        if (u0 == 'm' && u1 == 's') { mult = 1000000LL; s += 2; }
        else if (u0 == 'u' && u1 == 's') { mult = 1000LL; s += 2; }
        else if (u0 == 'n' && u1 == 's') { mult = 1LL; s += 2; }
        else if (u0 == 'd') { mult = 86400000000000LL; s += 1; }
        else if (u0 == 'h') { mult = 3600000000000LL; s += 1; }
        else if (u0 == 'm') { mult = 60000000000LL; s += 1; }
        else if (u0 == 's') { mult = 1000000000LL; s += 1; }
        total += static_cast<int64_t>(val * static_cast<double>(mult));
    }
    return total;
}

inline void read_int(const char*& s, long long& out) noexcept {
    char* end = nullptr;
    out = std::strtoll(s, &end, 10);
    if (end != s) s = end;
}

inline int64_t parse_tod_ns(const char* s) noexcept {
    s = skip_literal_prefix(s);
    long long hh = 0, mm = 0, ss = 0;
    double frac = 0;
    read_int(s, hh);
    if (*s == ':') { ++s; read_int(s, mm); }
    if (*s == ':') { ++s; read_int(s, ss); }
    if (*s == '.') { char* e = nullptr; frac = std::strtod(s, &e); if (e != s) s = e; }
    return hh * 3600000000000LL + mm * 60000000000LL + ss * 1000000000LL +
           static_cast<int64_t>(frac * 1e9);
}

// Days from 1970-01-01 for a proleptic-Gregorian date (Hinnant's algorithm).
inline int64_t days_from_civil(long long y, long long m, long long d) noexcept {
    y -= (m <= 2);
    const long long era = (y >= 0 ? y : y - 399) / 400;
    const long long yoe = y - era * 400;
    const long long doy = (153 * (m > 2 ? m - 3 : m + 9) + 2) / 5 + d - 1;
    const long long doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + doe - 719468;
}

inline int64_t parse_date_days(const char* s) noexcept {
    s = skip_literal_prefix(s);
    long long y = 0, mo = 0, d = 0;
    read_int(s, y);
    if (*s == '-') { ++s; read_int(s, mo); }
    if (*s == '-') { ++s; read_int(s, d); }
    return days_from_civil(y, mo ? mo : 1, d ? d : 1);
}

inline int64_t parse_dt_ns(const char* s) noexcept {
    s = skip_literal_prefix(s);
    long long y = 0, mo = 0, d = 0, hh = 0, mm = 0, ss = 0;
    read_int(s, y);
    if (*s == '-') { ++s; read_int(s, mo); }
    if (*s == '-') { ++s; read_int(s, d); }
    if (*s == '-') { ++s; read_int(s, hh); }
    if (*s == ':') { ++s; read_int(s, mm); }
    if (*s == ':') { ++s; read_int(s, ss); }
    return days_from_civil(y, mo ? mo : 1, d ? d : 1) * 86400000000000LL +
           hh * 3600000000000LL + mm * 60000000000LL + ss * 1000000000LL;
}

} // namespace iec_strparse

// String overloads (more specialized than the numeric TO_* templates, so they
// win overload resolution for STRING arguments).
template<size_t N> inline IEC_TIME TO_TIME(const IECString<N>& s) noexcept { return IEC_TIME(iec_strparse::parse_time_ns(s.c_str())); }
template<size_t N> inline IEC_TIME TO_TIME(const IECStringVar<N>& s) noexcept { return IEC_TIME(iec_strparse::parse_time_ns(s.get().c_str())); }
template<size_t N> inline IEC_TOD TO_TOD(const IECString<N>& s) noexcept { return IEC_TOD(iec_strparse::parse_tod_ns(s.c_str())); }
template<size_t N> inline IEC_TOD TO_TOD(const IECStringVar<N>& s) noexcept { return IEC_TOD(iec_strparse::parse_tod_ns(s.get().c_str())); }
template<size_t N> inline IEC_DATE TO_DATE(const IECString<N>& s) noexcept { return IEC_DATE(iec_strparse::parse_date_days(s.c_str())); }
template<size_t N> inline IEC_DATE TO_DATE(const IECStringVar<N>& s) noexcept { return IEC_DATE(iec_strparse::parse_date_days(s.get().c_str())); }
template<size_t N> inline IEC_DT TO_DT(const IECString<N>& s) noexcept { return IEC_DT(iec_strparse::parse_dt_ns(s.c_str())); }
template<size_t N> inline IEC_DT TO_DT(const IECStringVar<N>& s) noexcept { return IEC_DT(iec_strparse::parse_dt_ns(s.get().c_str())); }
inline IEC_TIME TO_TIME(const char* s) noexcept { return IEC_TIME(iec_strparse::parse_time_ns(s)); }
inline IEC_TOD TO_TOD(const char* s) noexcept { return IEC_TOD(iec_strparse::parse_tod_ns(s)); }
inline IEC_DATE TO_DATE(const char* s) noexcept { return IEC_DATE(iec_strparse::parse_date_days(s)); }
inline IEC_DT TO_DT(const char* s) noexcept { return IEC_DT(iec_strparse::parse_dt_ns(s)); }

// =============================================================================
// String / Wide String Conversion
// =============================================================================
//
// STRING <-> WSTRING: a STRING's characters are Windows-1252, a WSTRING's
// UTF-16 code units. Bytes 0x80..0x9F that Windows-1252 gives a character
// become that character; a code unit STRING has no character for becomes '?'.

namespace detail {
/** The characters of Windows-1252's bytes 0x80..0x9F; 0 for the five it leaves out. */
inline char16_t iec_cp1252_high(unsigned b) noexcept {
    static const char16_t high[32] = {
        0x20AC, 0, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021,
        0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017D, 0,
        0, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
        0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0, 0x017E, 0x0178};
    return high[b - 0x80];
}
}  // namespace detail

/** A STRING's character (Windows-1252) as UTF-16. */
inline char16_t iec_char_widen(unsigned char b) noexcept {
    if (b < 0x80 || b >= 0xA0) return b;
    const char16_t c = detail::iec_cp1252_high(b);
    return c != 0 ? c : static_cast<char16_t>(b);
}

/** A UTF-16 code unit as a STRING's character (Windows-1252), '?' where it has none. */
inline unsigned char iec_char_narrow(char16_t c) noexcept {
    if (c < 0x80 || (c >= 0xA0 && c <= 0xFF)) return static_cast<unsigned char>(c);
    if (c < 0xA0) return detail::iec_cp1252_high(c) != 0 ? '?' : static_cast<unsigned char>(c);
    for (unsigned b = 0x80; b < 0xA0; ++b) {
        if (detail::iec_cp1252_high(b) == c) return static_cast<unsigned char>(b);
    }
    return '?';
}

template<size_t SrcLen>
inline IECWString<SrcLen> STRING_TO_WSTRING(const IECString<SrcLen>& src) noexcept {
    IECWString<SrcLen> result;
    const size_t n = src.length();
    for (size_t i = 0; i < n; ++i) {
        result.append(iec_char_widen(static_cast<unsigned char>(src[i])));
    }
    return result;
}

// Overload for the per-variable wrapper (handles auto-unwrap).
template<size_t SrcLen>
inline IECWString<SrcLen> STRING_TO_WSTRING(const IECStringVar<SrcLen>& src) noexcept {
    return STRING_TO_WSTRING(iec_unwrap(src));
}

template<size_t SrcLen>
inline IECString<SrcLen> WSTRING_TO_STRING(const IECWString<SrcLen>& src) noexcept {
    IECString<SrcLen> result;
    const size_t n = src.length();
    for (size_t i = 0; i < n; ++i) {
        result.append(static_cast<char>(iec_char_narrow(src[i])));
    }
    return result;
}

template<size_t SrcLen>
inline IECString<SrcLen> WSTRING_TO_STRING(const IECWStringVar<SrcLen>& src) noexcept {
    return WSTRING_TO_STRING(iec_unwrap(src));
}

/** A STRING or WSTRING literal's text (a literal lowers to a C++ string literal). */
template<size_t K>
inline IECWString<254> STRING_TO_WSTRING(const char (&src)[K]) noexcept {
    return STRING_TO_WSTRING(IECString<254>(src));
}
template<size_t K>
inline IECString<254> WSTRING_TO_STRING(const char16_t (&src)[K]) noexcept {
    return WSTRING_TO_STRING(IECWString<254>(src));
}

// `*_TO_*` resolution in the frontend collapses STRING_TO_WSTRING /
// WSTRING_TO_STRING to plain TO_WSTRING / TO_STRING calls (cppName is
// `TO_${toType}`), so provide the matching aliases. Templated on the
// source type so they bind to either the bare class or the *Var
// wrapper without relying on conversions.

template<typename T>
inline auto TO_WSTRING(const T& src) noexcept -> decltype(STRING_TO_WSTRING(src)) {
    return STRING_TO_WSTRING(src);
}

/** WSTRING -> WSTRING: the value itself, as TO_STRING of a STRING. */
template<typename T, std::enable_if_t<iec_wstring_arg_t<T>::value, int> = 0>
inline auto TO_WSTRING(const T& src) noexcept -> decltype(iec_as_wstring(src)) {
    return iec_as_wstring(src);
}

/** Whether `STRING_TO_WSTRING` takes a T: a STRING variable or value. */
template<typename T, typename = void> struct iec_narrow_string_source : std::false_type {};
template<typename T>
struct iec_narrow_string_source<T, decltype(void(STRING_TO_WSTRING(std::declval<const T&>())))>
    : std::true_type {};

/** Number, BOOL or enumeration -> WSTRING: the text TO_STRING gives it, as
 *  wide characters (IEC 61131-3 Table 22, *_TO_WSTRING, as *_TO_STRING). */
template<typename T,
         std::enable_if_t<!iec_narrow_string_source<T>::value && !iec_wstring_arg_t<T>::value, int> = 0>
inline auto TO_WSTRING(const T& src) noexcept -> decltype(STRING_TO_WSTRING(TO_STRING(src))) {
    return STRING_TO_WSTRING(TO_STRING(src));
}

template<typename T>
inline auto TO_STRING(const T& src) noexcept -> decltype(WSTRING_TO_STRING(src)) {
    return WSTRING_TO_STRING(src);
}

// Enumeration -> STRING: the member's declared name for an enumeration
// declared {attribute 'to_string'} (CODESYS, "Attribute: to_string"), else
// the numeric value, as CODESYS gives without the attribute. A value no
// member has is given as its number too.
template<typename E>
inline IECString<254> iec_enum_to_string(E value) noexcept {
    using U = typename std::underlying_type<E>::type;
    const U raw = static_cast<U>(value);
    const char* name = enum_value_name(iec_enum_names<E>::desc(), static_cast<int64_t>(raw));
    if (name != nullptr) return IECString<254>(name);
    char buf[32];
    if (std::is_unsigned<U>::value) {
        std::snprintf(buf, sizeof(buf), "%llu", static_cast<unsigned long long>(raw));
    } else {
        std::snprintf(buf, sizeof(buf), "%lld", static_cast<long long>(raw));
    }
    return IECString<254>(buf);
}

template<typename E>
inline IECString<254> TO_STRING(const IEC_ENUM_Var<E>& v) noexcept {
    return iec_enum_to_string<E>(v.get());
}

template<typename E>
inline IECString<254> TO_STRING(const IEC_ENUM_Value<E>& v) noexcept {
    return iec_enum_to_string<E>(v.get());
}

template<typename E, std::enable_if_t<std::is_enum<E>::value, int> = 0>
inline IECString<254> TO_STRING(E v) noexcept {
    return iec_enum_to_string(v);
}

// =============================================================================
// CHAR and WCHAR (IEC 61131-3 Table 22, Table 27)
// =============================================================================
// A CHAR is a STRING's character (Windows-1252), a WCHAR a WSTRING's (UTF-16).
// Of a number or a bit string: its low 8 (16) bits; of a STRING (WSTRING):
// its first character, 0 for an empty one; CHAR <-> WCHAR maps the character
// sets, as STRING_TO_WSTRING does.

template<typename T,
         std::enable_if_t<std::is_arithmetic<decltype(detail::iec_convert_source(std::declval<const T&>()))>::value, int> = 0>
inline IEC_CHAR TO_CHAR(const T& v) noexcept {
    return IEC_CHAR(static_cast<CHAR_t>(iec_convert_value<uint8_t>(detail::iec_convert_source(v))));
}
template<typename T,
         std::enable_if_t<std::is_arithmetic<decltype(detail::iec_convert_source(std::declval<const T&>()))>::value, int> = 0>
inline IEC_WCHAR TO_WCHAR(const T& v) noexcept {
    return IEC_WCHAR(static_cast<WCHAR_t>(iec_convert_value<uint16_t>(detail::iec_convert_source(v))));
}
inline IEC_CHAR TO_CHAR(const IECVar<char16_t>& c) noexcept {
    return IEC_CHAR(static_cast<CHAR_t>(iec_char_narrow(iec_unwrap(c))));
}
inline IEC_WCHAR TO_WCHAR(const IECVar<char>& c) noexcept {
    return IEC_WCHAR(iec_char_widen(static_cast<unsigned char>(iec_unwrap(c))));
}
template<typename S, enable_if_string_args<S> = 0>
inline IEC_CHAR TO_CHAR(const S& s) noexcept {
    return IEC_CHAR(iec_as_string(s)[0]);
}
template<typename S, std::enable_if_t<iec_wstring_arg_t<S>::value, int> = 0>
inline IEC_WCHAR TO_WCHAR(const S& s) noexcept {
    return IEC_WCHAR(iec_as_wstring(s)[0]);
}

/** CHAR_TO_STRING, WCHAR_TO_WSTRING: a string of the one character. */
inline IECString<254> TO_STRING(const IECVar<char>& c) noexcept {
    IECString<254> r;
    r.append(iec_unwrap(c));
    return r;
}
inline IECWString<254> TO_WSTRING(const IECVar<char16_t>& c) noexcept {
    IECWString<254> r;
    r.append(iec_unwrap(c));
    return r;
}

/** BOOL as text, for a C++ bool (a literal) as for a BOOL variable. */
inline IECString<254> TO_STRING(bool v) noexcept {
    return IECString<254>(v ? "TRUE" : "FALSE");
}

/** A signed integer's bits as the unsigned integer of its width: a signed
 *  number into a wider bit string fills the rightmost bytes, the others zero
 *  (IEC 61131-3 6.6.2.5.5). */
template<typename T>
inline auto iec_zero_extend(const T& v) noexcept
    -> std::make_unsigned_t<decltype(iec_unwrap(v))> {
    return static_cast<std::make_unsigned_t<decltype(iec_unwrap(v))>>(iec_unwrap(v));
}

// =============================================================================
// WSTRING → Numeric Conversions
// =============================================================================
//
// IEC 61131-3: WSTRING_TO_INT / WSTRING_TO_REAL / etc. all route through
// WSTRING_TO_STRING (lossy narrow-to-ASCII; same caveat the standard
// transcoding helpers document) and then reuse the STRING parsers
// already defined in iec_string.hpp.  This keeps the parsing semantics
// (strtoul / strtol / strtod) byte-identical between the STRING and
// WSTRING surfaces, and the narrow conversion is correct for the
// numeric ASCII / Latin-1 subset users actually write into STRING
// literals.

template<size_t N>
inline IEC_BOOL TO_BOOL(const IECWString<N>& s) noexcept {
    return TO_BOOL(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_BOOL TO_BOOL(const IECWStringVar<N>& s) noexcept {
    return TO_BOOL(s.get());
}

template<size_t N>
inline IEC_SINT TO_SINT(const IECWString<N>& s) noexcept {
    return TO_SINT(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_SINT TO_SINT(const IECWStringVar<N>& s) noexcept {
    return TO_SINT(s.get());
}

template<size_t N>
inline IEC_INT TO_INT(const IECWString<N>& s) noexcept {
    return TO_INT(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_INT TO_INT(const IECWStringVar<N>& s) noexcept {
    return TO_INT(s.get());
}

template<size_t N>
inline IEC_DINT TO_DINT(const IECWString<N>& s) noexcept {
    return TO_DINT(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_DINT TO_DINT(const IECWStringVar<N>& s) noexcept {
    return TO_DINT(s.get());
}

template<size_t N>
inline IEC_LINT TO_LINT(const IECWString<N>& s) noexcept {
    return TO_LINT(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_LINT TO_LINT(const IECWStringVar<N>& s) noexcept {
    return TO_LINT(s.get());
}

template<size_t N>
inline IEC_USINT TO_USINT(const IECWString<N>& s) noexcept {
    return TO_USINT(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_USINT TO_USINT(const IECWStringVar<N>& s) noexcept {
    return TO_USINT(s.get());
}

template<size_t N>
inline IEC_UINT TO_UINT(const IECWString<N>& s) noexcept {
    return TO_UINT(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_UINT TO_UINT(const IECWStringVar<N>& s) noexcept {
    return TO_UINT(s.get());
}

template<size_t N>
inline IEC_UDINT TO_UDINT(const IECWString<N>& s) noexcept {
    return TO_UDINT(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_UDINT TO_UDINT(const IECWStringVar<N>& s) noexcept {
    return TO_UDINT(s.get());
}

template<size_t N>
inline IEC_ULINT TO_ULINT(const IECWString<N>& s) noexcept {
    return TO_ULINT(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_ULINT TO_ULINT(const IECWStringVar<N>& s) noexcept {
    return TO_ULINT(s.get());
}

template<size_t N>
inline IEC_REAL TO_REAL(const IECWString<N>& s) noexcept {
    return TO_REAL(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_REAL TO_REAL(const IECWStringVar<N>& s) noexcept {
    return TO_REAL(s.get());
}

template<size_t N>
inline IEC_LREAL TO_LREAL(const IECWString<N>& s) noexcept {
    return TO_LREAL(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_LREAL TO_LREAL(const IECWStringVar<N>& s) noexcept {
    return TO_LREAL(s.get());
}

template<size_t N>
inline IEC_BYTE TO_BYTE(const IECWString<N>& s) noexcept {
    return TO_BYTE(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_BYTE TO_BYTE(const IECWStringVar<N>& s) noexcept {
    return TO_BYTE(s.get());
}

template<size_t N>
inline IEC_WORD TO_WORD(const IECWString<N>& s) noexcept {
    return TO_WORD(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_WORD TO_WORD(const IECWStringVar<N>& s) noexcept {
    return TO_WORD(s.get());
}

template<size_t N>
inline IEC_DWORD TO_DWORD(const IECWString<N>& s) noexcept {
    return TO_DWORD(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_DWORD TO_DWORD(const IECWStringVar<N>& s) noexcept {
    return TO_DWORD(s.get());
}

template<size_t N>
inline IEC_LWORD TO_LWORD(const IECWString<N>& s) noexcept {
    return TO_LWORD(WSTRING_TO_STRING(s));
}
template<size_t N>
inline IEC_LWORD TO_LWORD(const IECWStringVar<N>& s) noexcept {
    return TO_LWORD(s.get());
}

// =============================================================================
// Typed truncation and BCD (IEC 61131-3 Table 22, 2b to 4)
// =============================================================================

/** REAL_TRUNC_INT, TRUNC_INT ...: toward zero, as int64 (saturating; ULINT
 *  through the unsigned range), then the target's low bits. NaN gives 0. */
template<typename To, typename T>
inline To iec_trunc_to(const T& v) noexcept {
    using V = typename To::value_type;
    const double d = std::trunc(static_cast<double>(iec_unwrap(v)));
    return To(static_cast<V>(detail::iec_whole_to_bits64(d, std::is_unsigned<V>::value && sizeof(V) == 8)));
}

/** The bits of a value as an unsigned 64-bit number (a signed one's own bits, zero-extended). */
template<typename T>
inline uint64_t iec_bits64(const T& v) noexcept {
    using V = std::decay_t<decltype(iec_unwrap(v))>;
    return static_cast<uint64_t>(static_cast<std::make_unsigned_t<V>>(iec_unwrap(v)));
}

/** Whether the low `digits` 4-bit groups of v are each 0 to 9. */
inline bool iec_bcd_valid(uint64_t v, int digits) noexcept {
    const uint64_t mask = digits >= 16 ? ~uint64_t(0) : ((uint64_t(1) << (4 * digits)) - 1);
    // a group above 9 has bit 3 and bit 2 or bit 1 set
    return ((v & ((v << 1) | (v << 2))) & (UINT64_C(0x8888888888888888) & mask)) == 0;
}

/** BCD of `digits` digits to a number; -1 (every bit set) when v is not BCD. */
inline int64_t iec_bcd_decode(uint64_t v, int digits) noexcept {
    if (!iec_bcd_valid(v, digits)) return -1;
    int64_t r = 0, p = 1;
    for (int i = 0; i < digits; ++i, p *= 10) r += static_cast<int64_t>((v >> (4 * i)) & 15) * p;
    return r;
}

/** A number to BCD of `digits` digits; -1 (every bit set) when it is negative
 *  or has more digits. */
inline int64_t iec_bcd_encode(int64_t v, int digits) noexcept {
    int64_t limit = 1;
    for (int i = 0; i < digits; ++i) limit *= 10;
    if (v < 0 || v > limit - 1) return -1;
    uint64_t r = 0;
    for (int i = 0; i < digits; ++i, v /= 10) r |= static_cast<uint64_t>(v % 10) << (4 * i);
    return static_cast<int64_t>(r);
}

/** WORD_BCD_TO_INT, BCD_TO_UINT ...: the BCD of `digits` digits in v, as To. */
template<typename To, typename T>
inline To iec_from_bcd(const T& v, int digits) noexcept {
    return To(static_cast<typename To::value_type>(iec_bcd_decode(iec_bits64(v), digits)));
}

/** INT_TO_BCD_WORD, TO_BCD_BYTE ...: v as BCD of `digits` digits, as To. */
template<typename To, typename T>
inline To iec_to_bcd(const T& v, int digits) noexcept {
    return To(static_cast<typename To::value_type>(iec_bcd_encode(static_cast<int64_t>(iec_unwrap(v)), digits)));
}

// =============================================================================
// Validate functions (IEC 61131-3 Table 39)
// =============================================================================

/** IS_VALID: FALSE for NaN and for an infinity. */
template<typename T, enable_if_any_real<T> = 0>
inline IEC_BOOL IS_VALID(const T& v) noexcept {
    return IEC_BOOL(std::isfinite(static_cast<double>(iec_unwrap(v))));
}

/** IS_VALID_BCD: every 4 bits of the bit string 0 to 9. */
template<typename T>
inline IEC_BOOL IS_VALID_BCD(const T& v) noexcept {
    return IEC_BOOL(iec_bcd_valid(iec_bits64(v), static_cast<int>(2 * sizeof(iec_unwrap(v)))));
}

// =============================================================================
// Concatenate and split dates and times (IEC 61131-3 Table 36)
// =============================================================================
// The parts are numbers of any integer type; DATE counts days, the others
// nanoseconds. 1970-01-01 was a Thursday.

namespace detail {
constexpr int64_t iec_ns_per_day = 86400000000000LL;
inline int64_t iec_tod_ns(int64_t h, int64_t mi, int64_t s, int64_t ms) noexcept {
    return ((h * 60 + mi) * 60 + s) * 1000000000LL + ms * 1000000LL;
}
/** Year, month and day of a number of days since 1970-01-01 (H. Hinnant's civil_from_days). */
inline void iec_civil_from_days(int64_t z, int64_t& y, int64_t& m, int64_t& d) noexcept {
    z += 719468;
    const int64_t era = (z >= 0 ? z : z - 146096) / 146097;
    const int64_t doe = z - era * 146097;
    const int64_t yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    const int64_t doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    const int64_t mp = (5 * doy + 2) / 153;
    d = doy - (153 * mp + 2) / 5 + 1;
    m = mp < 10 ? mp + 3 : mp - 9;
    y = yoe + era * 400 + (m <= 2);
}
/** Whole days of nanoseconds since 1970-01-01, rounded down. */
inline int64_t iec_days_of_ns(int64_t ns) noexcept {
    return ns / iec_ns_per_day - (ns % iec_ns_per_day < 0 ? 1 : 0);
}
template<typename P>
inline void iec_set_part(P& out, int64_t v) noexcept {
    out = static_cast<std::decay_t<decltype(iec_unwrap(out))>>(v);
}
inline void iec_split_tod(int64_t tod, int64_t& h, int64_t& mi, int64_t& s, int64_t& ms) noexcept {
    h = tod / 3600000000000LL;
    mi = (tod / 60000000000LL) % 60;
    s = (tod / 1000000000LL) % 60;
    ms = (tod / 1000000LL) % 1000;
}
}  // namespace detail

template<typename Y, typename M, typename D>
inline IEC_DATE CONCAT_DATE(const Y& year, const M& month, const D& day) noexcept {
    return IEC_DATE(static_cast<DATE_t>(iec_strparse::days_from_civil(
        static_cast<int64_t>(iec_unwrap(year)), static_cast<int64_t>(iec_unwrap(month)),
        static_cast<int64_t>(iec_unwrap(day)))));
}

template<typename H, typename MI, typename S, typename MS>
inline IEC_TOD CONCAT_TOD(const H& h, const MI& mi, const S& s, const MS& ms) noexcept {
    return IEC_TOD(static_cast<TOD_t>(detail::iec_tod_ns(
        static_cast<int64_t>(iec_unwrap(h)), static_cast<int64_t>(iec_unwrap(mi)),
        static_cast<int64_t>(iec_unwrap(s)), static_cast<int64_t>(iec_unwrap(ms)))));
}

template<typename H, typename MI, typename S, typename MS>
inline IEC_LTOD CONCAT_LTOD(const H& h, const MI& mi, const S& s, const MS& ms) noexcept {
    return IEC_LTOD(static_cast<LTOD_t>(iec_unwrap(CONCAT_TOD(h, mi, s, ms))));
}

template<typename Y, typename M, typename D, typename H, typename MI, typename S, typename MS>
inline IEC_DT CONCAT_DT(const Y& year, const M& month, const D& day, const H& h, const MI& mi,
                        const S& s, const MS& ms) noexcept {
    return IEC_DT(static_cast<DT_t>(iec_unwrap(CONCAT_DATE(year, month, day)) * detail::iec_ns_per_day +
                                    iec_unwrap(CONCAT_TOD(h, mi, s, ms))));
}

template<typename Y, typename M, typename D, typename H, typename MI, typename S, typename MS>
inline IEC_LDT CONCAT_LDT(const Y& year, const M& month, const D& day, const H& h, const MI& mi,
                          const S& s, const MS& ms) noexcept {
    return IEC_LDT(static_cast<LDT_t>(iec_unwrap(CONCAT_DT(year, month, day, h, mi, s, ms))));
}

inline IEC_LDT CONCAT_DATE_LTOD(IEC_DATE date, IEC_LTOD tod) noexcept {
    return IEC_LDT(static_cast<LDT_t>(iec_unwrap(date) * detail::iec_ns_per_day + iec_unwrap(tod)));
}

template<typename Y, typename M, typename D>
inline IEC_BOOL SPLIT_DATE(IEC_DATE in, Y& year, M& month, D& day) noexcept {
    int64_t y, m, d;
    detail::iec_civil_from_days(iec_unwrap(in), y, m, d);
    detail::iec_set_part(year, y);
    detail::iec_set_part(month, m);
    detail::iec_set_part(day, d);
    return IEC_BOOL(true);
}

template<typename H, typename MI, typename S, typename MS>
inline IEC_BOOL SPLIT_TOD(IEC_TOD in, H& h, MI& mi, S& s, MS& ms) noexcept {
    int64_t a, b, c, e;
    detail::iec_split_tod(iec_unwrap(in), a, b, c, e);
    detail::iec_set_part(h, a);
    detail::iec_set_part(mi, b);
    detail::iec_set_part(s, c);
    detail::iec_set_part(ms, e);
    return IEC_BOOL(true);
}

template<typename H, typename MI, typename S, typename MS>
inline IEC_BOOL SPLIT_LTOD(IEC_LTOD in, H& h, MI& mi, S& s, MS& ms) noexcept {
    return SPLIT_TOD(IEC_TOD(static_cast<TOD_t>(iec_unwrap(in))), h, mi, s, ms);
}

template<typename Y, typename M, typename D, typename H, typename MI, typename S, typename MS>
inline IEC_BOOL SPLIT_DT(IEC_DT in, Y& year, M& month, D& day, H& h, MI& mi, S& s, MS& ms) noexcept {
    const int64_t days = detail::iec_days_of_ns(iec_unwrap(in));
    SPLIT_DATE(IEC_DATE(static_cast<DATE_t>(days)), year, month, day);
    return SPLIT_TOD(IEC_TOD(static_cast<TOD_t>(iec_unwrap(in) - days * detail::iec_ns_per_day)), h, mi, s, ms);
}

template<typename Y, typename M, typename D, typename H, typename MI, typename S, typename MS>
inline IEC_BOOL SPLIT_LDT(IEC_LDT in, Y& year, M& month, D& day, H& h, MI& mi, S& s, MS& ms) noexcept {
    return SPLIT_DT(IEC_DT(static_cast<DT_t>(iec_unwrap(in))), year, month, day, h, mi, s, ms);
}

/** DAY_OF_WEEK: 0 for Sunday, 1 for Monday, ..., 6 for Saturday. Under its
 *  own name, so a library's DAY_OF_WEEK (OSCAT's counts from Monday = 1)
 *  is not hidden or made ambiguous by it (iec_date.hpp). */
inline IEC_USINT IEC_DAY_OF_WEEK(IEC_DATE in) noexcept {
    return IEC_USINT(static_cast<USINT_t>((iec_unwrap(in) % 7 + 11) % 7));
}

// =============================================================================
// Endianness (IEC 61131-3 Table 37)
// =============================================================================
// The targets keep data little-endian. TO_BIG_ENDIAN and FROM_BIG_ENDIAN turn
// the bytes of a value around; codegen calls this only for the types they turn.

namespace detail {
template<size_t N> struct iec_uint_of_size;
template<> struct iec_uint_of_size<1> { using type = uint8_t; };
template<> struct iec_uint_of_size<2> { using type = uint16_t; };
template<> struct iec_uint_of_size<4> { using type = uint32_t; };
template<> struct iec_uint_of_size<8> { using type = uint64_t; };
}  // namespace detail

template<typename T>
inline T iec_byte_swap(const T& v) noexcept {
    using V = std::decay_t<decltype(iec_unwrap(v))>;
    using U = typename detail::iec_uint_of_size<sizeof(V)>::type;
    const V value = iec_unwrap(v);
    U bits;
    std::memcpy(&bits, &value, sizeof(V));
    U turned = 0;
    for (size_t i = 0; i < sizeof(V); ++i) {
        turned = static_cast<U>(turned | (((bits >> (8 * i)) & 0xFFu) << (8 * (sizeof(V) - 1 - i))));
    }
    V out;
    std::memcpy(&out, &turned, sizeof(V));
    return T(out);
}

// =============================================================================
// Time Utilities
// =============================================================================

/**
 * Create a TIME value from milliseconds
 */
inline IEC_TIME TIME_FROM_MS(int64_t ms) noexcept {
    return IEC_TIME(ms * 1000000); // Convert to nanoseconds
}

/**
 * Create a TIME value from seconds
 */
inline IEC_TIME TIME_FROM_S(double s) noexcept {
    return IEC_TIME(static_cast<int64_t>(s * 1000000000.0));
}

/**
 * Get milliseconds from a TIME value
 */
inline int64_t TIME_TO_MS(IEC_TIME t) noexcept {
    return iec_unwrap(t) / 1000000;
}

/**
 * Get seconds from a TIME value
 */
inline double TIME_TO_S(IEC_TIME t) noexcept {
    return static_cast<double>(iec_unwrap(t)) / 1000000000.0;
}

// =============================================================================
// Variadic Arithmetic Functions (ANY_NUM -> ANY_NUM)
// =============================================================================

/**
 * NEG - Negation (unary minus)
 * Input: ANY_NUM, Output: ANY_NUM (same type)
 */
template<typename T, enable_if_any_num<T> = 0>
inline T NEG(T value) noexcept {
    return T(-iec_unwrap(value));
}

/**
 * ADD - Addition (variadic)
 * Input: ANY_NUM, Output: ANY_NUM (same type)
 * Adds two or more values together
 */
template<typename T, enable_if_any_num<T> = 0>
inline T ADD(T a, T b) noexcept {
    return T(iec_unwrap(a) + iec_unwrap(b));
}

template<typename T, typename... Args, enable_if_any_num<T> = 0>
inline T ADD(T first, T second, Args... rest) noexcept {
    return ADD(T(iec_unwrap(first) + iec_unwrap(second)), rest...);
}

/**
 * MUL - Multiplication (variadic)
 * Input: ANY_NUM, Output: ANY_NUM (same type)
 * Multiplies two or more values together
 */
template<typename T, enable_if_any_num<T> = 0>
inline T MUL(T a, T b) noexcept {
    return T(iec_unwrap(a) * iec_unwrap(b));
}

template<typename T, typename... Args, enable_if_any_num<T> = 0>
inline T MUL(T first, T second, Args... rest) noexcept {
    return MUL(T(iec_unwrap(first) * iec_unwrap(second)), rest...);
}

/**
 * SUB - Subtraction
 * Input: ANY_NUM, Output: ANY_NUM (same type)
 * Subtracts second value from first
 */
template<typename T, enable_if_any_num<T> = 0>
inline T SUB(T a, T b) noexcept {
    return T(iec_unwrap(a) - iec_unwrap(b));
}

/**
 * `a / b` as ST has it. An integer division by zero is an error (IEC 61131-3
 * Table 71 note a): it throws DivisionByZeroException, or on a target without
 * exceptions calls iec_runtime_fault(DivisionByZero), where C++ would be
 * undefined (SIGFPE on most CPUs). The most negative value divided by -1
 * wraps, as two's complement arithmetic in the result's width does, where C++
 * would trap. A REAL division keeps IEEE 754 (an infinity or NaN).
 */
namespace detail {
/** An integer division's divisor, checked: 0 is a fault. */
template<typename R>
inline void iec_check_divisor(R d) {
    if (d == R(0)) {
#if STRUCPP_HAS_EXCEPTIONS
        throw DivisionByZeroException();
#else
        iec_runtime_fault(IecFault::DivisionByZero, "division");
#endif
    }
}
/** x / -1 of a signed integer: -x, wrapped (the most negative x stays). */
template<typename R>
inline bool iec_div_minus_one(R a, R d, R& out, std::true_type /*signed*/) {
    using U = typename std::make_unsigned<R>::type;
    if (d != R(-1)) return false;
    out = static_cast<R>(U(0) - static_cast<U>(a));
    return true;
}
template<typename R>
inline bool iec_div_minus_one(R, R, R&, std::false_type) { return false; }

template<typename R, typename A, typename B>
inline R iec_divide_impl(const A& a, const B& b, std::true_type /*integer*/) {
    const R d = static_cast<R>(b);
    iec_check_divisor(d);
    R out;
    if (iec_div_minus_one<R>(static_cast<R>(a), d, out,
                             std::integral_constant<bool, std::is_signed<R>::value>{}))
        return out;
    return static_cast<R>(a / b);
}
template<typename R, typename A, typename B>
inline R iec_divide_impl(const A& a, const B& b, std::false_type) {
    return a / b;
}

template<typename R, typename A, typename B>
inline R iec_modulo_impl(const A& a, const B& b, std::true_type /*signed*/) {
    const R d = static_cast<R>(b);
    return d == R(0) || d == R(-1) ? R(0) : static_cast<R>(a % b);
}
template<typename R, typename A, typename B>
inline R iec_modulo_impl(const A& a, const B& b, std::false_type) {
    const R d = static_cast<R>(b);
    return d == R(0) ? R(0) : static_cast<R>(a % b);
}
}  // namespace detail

template<typename A, typename B>
inline auto iec_divide(const A& a, const B& b) -> decltype(a / b) {
    using R = decltype(a / b);
    return detail::iec_divide_impl<R>(
        a, b,
        std::integral_constant<bool, std::is_integral<R>::value &&
                                         !std::is_same<R, bool>::value>{});
}

/**
 * The counting of a FOR loop (IEC 61131-3 7.3.3.4.2): the final value and the
 * increment are evaluated once, before the loop; the test is made before each
 * pass, on the next value as computed in 64 bits and before it is stored in
 * the control variable, so a loop that runs up to the largest value of the
 * variable's type ends (`FOR s := 120 TO 127` on a SINT runs 8 times and
 * leaves s at -128) where a test of the stored variable would never fail.
 */
template<typename V>
struct IEC_FOR {
    using T = iec_underlying_type_t<std::decay_t<V>>;
    using W = std::conditional_t<std::is_unsigned<T>::value && sizeof(T) == 8, uint64_t, int64_t>;
    W to, by, next = 0;
    bool started = false;
    /** `wrap`: a final value that is not a literal is first a value of the variable's type. */
    template<typename E, typename S>
    IEC_FOR(const E& to_, const S& by_, bool wrap)
        : to(wrap ? static_cast<W>(static_cast<T>(iec_unwrap(to_))) : static_cast<W>(iec_unwrap(to_))),
          by(static_cast<W>(iec_unwrap(by_))) {}
    /** Before each pass: the first sees the control variable as the start value left it. */
    template<typename X>
    bool test(const X& v) {
        if (!started) { next = static_cast<W>(static_cast<T>(v)); started = true; }
        return static_cast<int64_t>(by) < 0 ? next >= to : next <= to;
    }
    /** After each pass: the next value, stored in the variable in its own width. */
    template<typename X>
    void step(X& v) {
        next = static_cast<W>(static_cast<T>(v)) + by;
        v = static_cast<T>(next);
    }
};

/**
 * `a MOD b` as ST has it, of integers: IN1 - (IN1 / IN2) * IN2 (IEC 61131-3
 * Table 29 note e), and 0 when IN2 is 0, as ModBee's VM gives it; x MOD -1 is
 * 0 also for the most negative x, where C++ would trap.
 */
template<typename A, typename B>
inline auto iec_modulo(const A& a, const B& b) -> decltype(a % b) {
    using R = decltype(a % b);
    return detail::iec_modulo_impl<R>(
        a, b, std::integral_constant<bool, std::is_signed<R>::value>{});
}

/**
 * DIV - Division
 * Input: ANY_NUM, Output: ANY_NUM (same type)
 * Divides first value by second
 */
template<typename T, enable_if_any_num<T> = 0>
inline T DIV(T a, T b) {
    return T(iec_divide(iec_unwrap(a), iec_unwrap(b)));
}

/**
 * MOD - Modulo
 * Input: ANY_NUM, Output: ANY_NUM (same type)
 * Returns remainder of division
 */
namespace detail {
template<typename T>
inline T iec_mod_impl(T a, T b, std::true_type /*floating*/) noexcept {
    return T(std::fmod(static_cast<iec_real_math_t<T>>(iec_unwrap(a)), static_cast<iec_real_math_t<T>>(iec_unwrap(b))));
}
template<typename T>
inline T iec_mod_impl(T a, T b, std::false_type) noexcept {
    return T(iec_modulo(iec_unwrap(a), iec_unwrap(b)));
}
}  // namespace detail

template<typename T, enable_if_any_num<T> = 0>
inline T MOD(T a, T b) noexcept {
    return detail::iec_mod_impl(
        a, b,
        std::integral_constant<bool,
            std::is_floating_point<iec_underlying_type_t<T>>::value>{});
}

// =============================================================================
// Variadic Bitwise Functions (ANY_BIT -> ANY_BIT)
// =============================================================================

/**
 * NOT - Bitwise NOT (one's complement)
 * Input: ANY_BIT, Output: ANY_BIT (same type)
 *
 * BOOL needs logical negation, not bitwise: `~bool(true)` integer-promotes
 * to `~1 == -2`, and converting back via `bool(-2)` is `true` (any non-zero
 * is true), so the bitwise path returns `true` for both inputs. The
 * IEC_BOOL specialization handles wrapped booleans, but expressions like
 * `NOT(a == b)` instantiate the primary template with `T = bool` (raw)
 * because IECVar's comparison operators return plain `bool`. Add a
 * raw-bool specialization that uses `!` so NOT(comparison) works.
 */
template<typename T, enable_if_any_bit<T> = 0>
inline T NOT(T value) noexcept {
    return T(~iec_unwrap(value));
}

template<>
inline bool NOT(bool value) noexcept {
    return !value;
}

template<>
inline IEC_BOOL NOT(IEC_BOOL value) noexcept {
    return IEC_BOOL(!iec_unwrap(value));
}

/**
 * AND - Bitwise AND (variadic)
 * Input: ANY_BIT, Output: ANY_BIT (same type)
 */
template<typename T, enable_if_any_bit<T> = 0>
inline T AND(T a, T b) noexcept {
    return T(iec_unwrap(a) & iec_unwrap(b));
}

template<typename T, typename... Args, enable_if_any_bit<T> = 0>
inline T AND(T first, T second, Args... rest) noexcept {
    return AND(T(iec_unwrap(first) & iec_unwrap(second)), rest...);
}

/**
 * OR - Bitwise OR (variadic)
 * Input: ANY_BIT, Output: ANY_BIT (same type)
 */
template<typename T, enable_if_any_bit<T> = 0>
inline T OR(T a, T b) noexcept {
    return T(iec_unwrap(a) | iec_unwrap(b));
}

template<typename T, typename... Args, enable_if_any_bit<T> = 0>
inline T OR(T first, T second, Args... rest) noexcept {
    return OR(T(iec_unwrap(first) | iec_unwrap(second)), rest...);
}

/**
 * XOR - Bitwise XOR (variadic)
 * Input: ANY_BIT, Output: ANY_BIT (same type)
 */
template<typename T, enable_if_any_bit<T> = 0>
inline T XOR(T a, T b) noexcept {
    return T(iec_unwrap(a) ^ iec_unwrap(b));
}

template<typename T, typename... Args, enable_if_any_bit<T> = 0>
inline T XOR(T first, T second, Args... rest) noexcept {
    return XOR(T(iec_unwrap(first) ^ iec_unwrap(second)), rest...);
}

// =============================================================================
// Variadic Selection Functions (ANY_ELEMENTARY)
// =============================================================================

/**
 * MAX - Maximum (variadic)
 * Input: ANY_ELEMENTARY, Output: ANY_ELEMENTARY (same type)
 * Returns the maximum of two or more values
 */
// Three-or-more arguments only; the two-argument base case is defined above.
// Recursion instead of `if constexpr (sizeof...(rest) > 0)`, which is C++17.
// `third` keeps its own type so the recursion still reaches the mixed-type
// two-argument overload — OSCAT passes INT and DINT to the same call.
template<typename T, typename U, typename... Args, enable_if_any_elementary<T> = 0>
inline auto MAX(T first, T second, U third, Args... rest) noexcept {
    return MAX(MAX(first, second), third, rest...);
}

/**
 * MIN - Minimum (variadic)
 * Input: ANY_ELEMENTARY, Output: ANY_ELEMENTARY (same type)
 * Returns the minimum of two or more values
 */
// Three-or-more arguments only; the two-argument base case is defined above.
// Recursion instead of `if constexpr (sizeof...(rest) > 0)`, which is C++17.
// `third` keeps its own type so the recursion still reaches the mixed-type
// two-argument overload — OSCAT passes INT and DINT to the same call.
template<typename T, typename U, typename... Args, enable_if_any_elementary<T> = 0>
inline auto MIN(T first, T second, U third, Args... rest) noexcept {
    return MIN(MIN(first, second), third, rest...);
}

/**
 * MOVE - Copy value (identity function)
 * Input: ANY, Output: ANY (same type)
 * Used for explicit value copying in ST
 */
template<typename T>
inline T MOVE(T value) noexcept {
    return value;
}

// =============================================================================
// Scan-Cycle Time (CODESYS/MatIEC-compatible)
// =============================================================================

/**
 * Global scan-cycle time in nanoseconds.
 * Advanced by the runtime before each scan cycle.
 * - REPL advances by common_ticktime each cycle.
 * - OpenPLC runtime advances before each task execution.
 * - Test runner resets to 0 before each test case.
 *
 * All calls to TIME() within the same cycle return the same value,
 * matching CODESYS behavior.
 */
#ifdef STRUCPP_THREADED
// Threaded runtime (OpenPLC v4): each IEC task runs on its own thread and must
// observe an IEC TIME() value that is STABLE for the duration of its scan and
// equal to the time at which the dispatcher released it. thread_local gives
// every worker its own TIME() base; the runtime stamps it via
// strucpp_set_current_time() at each dispatch, so a slow/overrunning task keeps
// reading its own snapshot while the dispatcher's master clock advances freely
// for the other tasks. Gated on STRUCPP_THREADED because single-threaded
// targets (Arduino/bare-metal) may have no TLS runtime — there it stays a plain
// global, which is correct for a one-thread scan loop.
#ifdef STRUCPP_PLATFORM_THREADS
// Where thread_local is missing or shared between threads (arm-none-eabi
// without gthreads), each thread's time lives on its RTOS; the runtime writes
// the calling thread's slot at each release.
extern "C" int64_t *strucpp_platform_current_time_slot(void);
#define STRUCPP_CURRENT_TIME_NS (*strucpp_platform_current_time_slot())
#else
inline int64_t& __current_time_ns_slot() {
    static thread_local int64_t slot = 0;
    return slot;
}
static thread_local int64_t& __CURRENT_TIME_NS = __current_time_ns_slot();
#define STRUCPP_CURRENT_TIME_NS (__CURRENT_TIME_NS)
#endif
#else
// One slot shared by every translation unit, reached through a reference so
// every existing use site still reads and writes the plain name. A header-scope
// `inline` variable would say this in one line, but that is C++17 and the
// runtime targets C++14.
inline int64_t& __current_time_ns_slot() {
    static int64_t slot = 0;
    return slot;
}
static int64_t& __CURRENT_TIME_NS = __current_time_ns_slot();
#define STRUCPP_CURRENT_TIME_NS (__CURRENT_TIME_NS)
#endif

/**
 * Returns the current scan-cycle time.
 * CODESYS-compatible: TIME() returns the same value for the entire cycle.
 */
inline IEC_TIME TIME() {
    return IEC_TIME(static_cast<TIME_t>(STRUCPP_CURRENT_TIME_NS));
}

/**
 * Wall-clock date-and-time override slot, in nanoseconds since the
 * Unix epoch.
 *
 * Platform integrations that *can* deliver real wall-clock time
 * (VPP packages with a DS3231 RTC chip wired up, Wi-Fi targets that
 * pull NTP, etc.) populate this before each scan and CURRENT_DT()
 * returns it verbatim. Targets without that capability leave it at 0
 * and CURRENT_DT() falls back to a meaningful-but-not-wall-clock
 * value — see the function comment for the full priority order.
 */
inline int64_t& __current_dt_ns_slot() {
    static int64_t slot = 0;
    return slot;
}
static int64_t& __CURRENT_DT_NS = __current_dt_ns_slot();

/**
 * CURRENT_DT() — wall-clock date-and-time.
 *
 * Returns the current absolute time as IEC_DT (nanoseconds since the
 * Unix epoch). Distinct from TIME() which returns the scan-cycle's
 * monotonic elapsed time, not a date.
 *
 * Resolution priority (highest first):
 *   1. `__CURRENT_DT_NS` when non-zero — the platform integration
 *      delivered a real wall-clock value (RTC chip, NTP, host syscall
 *      wired by an OpenPLC v4 runtime, etc.). Honoured on every
 *      target.
 *   2. std::chrono::system_clock on hosted targets — covers REPL, test
 *      runner, and any g++ build that didn't populate
 *      `__CURRENT_DT_NS`. Inherits CLOCK_REALTIME's quirks (can step
 *      backwards if the system clock is corrected); code needing
 *      strict monotonicity should use TIME() instead.
 *   3. `__CURRENT_TIME_NS` (time since program start) on bare-metal
 *      targets where std::chrono::system_clock isn't available.
 *      avr-gcc's libstdc++ ships `<chrono>` but omits `system_clock`,
 *      so we can't reach for it on Arduino / AVR. Returning uptime
 *      keeps the IEC_DT value monotonically advancing — programs that
 *      diff two CURRENT_DT() readings still see meaningful elapsed
 *      time, just expressed in seconds-since-boot rather than seconds-
 *      since-1970.
 *
 * VPP packages targeting hardware with an RTC override (1) by writing
 * `__CURRENT_DT_NS` from their platform glue. Nothing else in the
 * runtime needs to change to enable that path.
 */
inline IEC_DT CURRENT_DT() {
    if (__CURRENT_DT_NS != 0) {
        return IEC_DT(static_cast<DT_t>(__CURRENT_DT_NS));
    }
#ifdef __AVR__
    // No system_clock on avr-gcc. `__CURRENT_TIME_NS` advances
    // monotonically as the runtime drives the scan cycle, giving us
    // time-since-boot — meaningful for diffing timestamps even when
    // no RTC is wired up.
    return IEC_DT(static_cast<DT_t>(STRUCPP_CURRENT_TIME_NS));
#else
#if defined(__wasi__) || defined(__linux__)
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return IEC_DT(static_cast<DT_t>(static_cast<int64_t>(ts.tv_sec) * 1000000000LL + ts.tv_nsec));
#else
    using namespace std::chrono;
    auto now = system_clock::now();
    auto ns  = duration_cast<nanoseconds>(now.time_since_epoch()).count();
    return IEC_DT(static_cast<DT_t>(ns));
#endif
#endif
}

// =============================================================================
// CODESYS System Functions
// =============================================================================

/**
 * ADR(variable) - Returns the memory address of a variable.
 * CODESYS extension. Maps to address-of in C++, returning uintptr_t
 * for compatibility with pointer arithmetic.
 */
template<typename T>
inline IEC_ULINT ADR(T& var) {
    return static_cast<IEC_ULINT>(reinterpret_cast<std::uintptr_t>(&var));
}

/**
 * IEC_SIZEOF(var) - Returns the logical IEC type size in bytes.
 * For IECVar<T> types, returns sizeof(T) (the underlying type),
 * not sizeof(IECVar<T>) which includes the forcing wrapper overhead.
 * Matches CODESYS SIZEOF behavior: SIZEOF(INT) = 2, SIZEOF(DINT) = 4, etc.
 */
template<typename T>
inline IEC_UDINT IEC_SIZEOF(const IECVar<T>&) noexcept {
    return static_cast<IEC_UDINT>(sizeof(T));
}
template<typename T>
inline IEC_UDINT IEC_SIZEOF(const T&) noexcept {
    return static_cast<IEC_UDINT>(sizeof(T));
}

/** A pointer: its address, not the element distance kept beside it. */
template<typename T>
inline IEC_UDINT IEC_SIZEOF(const IEC_Ptr<T>&) noexcept {
    return static_cast<IEC_UDINT>(sizeof(void*));
}

/**
 * STRING / WSTRING: the character buffer, not the forcing wrapper.
 *
 * `IECStringVar` is not an `IECVar`, so without these the generic overload
 * reports 518 bytes for the default STRING where CODESYS reports 255.
 * `capacity + 1` for the terminator; a WSTRING is UCS-2, so doubled.
 */
template<size_t MaxLen>
inline IEC_UDINT IEC_SIZEOF(const IECStringVar<MaxLen>&) noexcept {
    return static_cast<IEC_UDINT>(MaxLen + 1);
}
template<size_t MaxLen>
inline IEC_UDINT IEC_SIZEOF(const IECString<MaxLen>&) noexcept {
    return static_cast<IEC_UDINT>(MaxLen + 1);
}
template<size_t MaxLen>
inline IEC_UDINT IEC_SIZEOF(const IECWStringVar<MaxLen>&) noexcept {
    return static_cast<IEC_UDINT>((MaxLen + 1) * sizeof(char16_t));
}
template<size_t MaxLen>
inline IEC_UDINT IEC_SIZEOF(const IECWString<MaxLen>&) noexcept {
    return static_cast<IEC_UDINT>((MaxLen + 1) * sizeof(char16_t));
}

/**
 * MEMCPY(dest, src, n) - Copies n bytes from src to dest.
 * CODESYS extension. Accepts uintptr_t addresses from ADR() for
 * pointer arithmetic compatibility.
 */
inline IEC_ULINT MEMCPY(IEC_ULINT dest, IEC_ULINT src, std::size_t n) {
    std::memcpy(reinterpret_cast<void*>(static_cast<std::uintptr_t>(dest)),
                reinterpret_cast<const void*>(static_cast<std::uintptr_t>(src)), n);
    return dest;
}

} // namespace strucpp
