// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// The one header the `modbee` writer's C++ includes (modbee-plc LEAN-RUNTIME-DESIGN.md 4.3, 6.1, 7.1): the context a
// program's code gets, the firmware's service list, ModBee's elementary types and the checks. No std::, no
// exceptions, no heap, no static constructors.
#pragma once
#include <stddef.h>
#include <stdint.h>

namespace plc {

struct Ctx;

// The firmware's services (design 7.1). Append-only inside a major version.
struct Services {
    uint16_t major, minor;
    uint32_t size;
    void (*fault)(Ctx& c, uint32_t site) __attribute__((noreturn));
    void (*loop_point)(Ctx& c);
    int64_t (*mono_ns)();
    uint8_t (*first_scan)(Ctx& c);         // 1 in the task's first cycle after a start
    int64_t (*cycle_time_ns)(Ctx& c);      // ns since boot at the start of the task's cycle: TIME(), TIME_MS()
    void (*soe_log)(Ctx& c, uint16_t id, int16_t value);   // a program event into the event log (SOE_LOG)
    void (*rtc_get)(int64_t* ns);          // the real-time clock: ns since 1970-01-01 (CURRENT_DT)
    // minor 1: a call of the runtime's own blocks (namespace MBSYS of modbee-system): id the CRC-32 of the function's
    // name, a its arguments, one 64-bit word each (what points: its address); its result as a word
    uint64_t (*native)(Ctx& c, uint32_t id, uint64_t* a);
    // minor 2: runs body(arg); a fault in it (but WATCHDOG) ends it and is the result, its site; 0: none (__TRY)
    uint32_t (*guard)(Ctx& c, void (*body)(void* arg), void* arg);
};

// What every function gets (design 4.3).
struct Ctx {
    const Services* svc;
    void* const* link;
    const uint16_t* vt;
    uint8_t* ram;
    const volatile uint32_t* waiting;
    uint32_t concerns;
    uint32_t budget;
    uint8_t task;
    uint8_t starting;         // image_init: 0 a start (FB_Init TRUE, FALSE), 1 the new data of an online change (FALSE,
                              // TRUE), 2 only the outputs' initial values are asked for (FB_Init is not called);
                              // image_exit: FB_Exit's input
    uint32_t calls_left;      // calls of the recursive bodies the task's room still allows (its task function sets it)
    uintptr_t stack_low;      // the lowest stack address a call may start below; 0: not checked (the runtime sets it)
    uint32_t version;         // another for each version of the program: what is kept by an address of the program's
                              // constants holds only for the same one (modbee_blocks.h)
    uint32_t done;            // image_exit, image_reinit: the calls made (Steps)
};

// image_exit and image_reinit: one step for each FB_Exit or FB_Reinit. After a fault in one the runtime calls again, and
// what was done, the faulted one too, is passed over.
struct Steps { uint32_t at; uint32_t& done; };
inline bool step(Steps& s) {
    if (++s.at <= s.done) return false;
    s.done = s.at;
    return true;
}

// A fault's site: the kind in the top byte (ModBee's FAULT codes), the place in the rest (the IDE maps it to POU
// and line).
enum FaultKind : uint32_t { DIV0 = 1, BOUNDS = 2, STACK_OVERFLOW = 3, CALL_DEPTH = 8, NULL_REF = 10 };
inline constexpr uint32_t site(FaultKind k, uint32_t at) { return (static_cast<uint32_t>(k) << 24) | (at & 0xFFFFFFu); }
[[noreturn]] inline void fault(Ctx& c, FaultKind k, uint32_t at) { c.svc->fault(c, site(k, at)); }

// __TRY: f, its statements, run by the runtime's guard; left: how they were left (0: at their end). The fault's site.
template <class F> inline uint32_t guard(Ctx& c, F& f, uint8_t& left) {
    struct Call { F& f; uint8_t& left; } call{f, left};
    return c.svc->guard(c, [](void* p) { Call& x = *static_cast<Call*>(p); x.left = x.f(); }, &call);
}
// The __SYSTEM.ExceptionCode of a fault (RTSEXCPT_...).
inline uint32_t exception_code(uint32_t site) {
    switch (site >> 24) {
        case DIV0: return 0x102;                          // DIVIDEBYZERO
        case BOUNDS: return 0x101;                        // ARRAYBOUNDS
        case NULL_REF: case 6: return 0x51;               // ACCESS_VIOLATION
        case STACK_OVERFLOW: case CALL_DEPTH: return 0x54;
        default: return 0x2000 + (site >> 24);            // VENDOR_EXCEPTION_BASE and the fault's own number
    }
}

// Where the stack is now: below the frame of the function this is in, which its first instruction has made.
__attribute__((always_inline)) inline uintptr_t stack_now() {
    uintptr_t s;
#if defined(__xtensa__)
    __asm__ volatile("mov %0, a1" : "=r"(s));
#elif defined(__riscv)
    __asm__ volatile("mv %0, sp" : "=r"(s));
#elif defined(__arm__) || defined(__aarch64__)
    __asm__ volatile("mov %0, sp" : "=r"(s));
#elif defined(__x86_64__)
    __asm__ volatile("movq %%rsp, %0" : "=r"(s));
#else
    s = reinterpret_cast<uintptr_t>(__builtin_frame_address(0));
#endif
    return s;
}

// A call of a recursive body (a method or block body that calls itself, directly or through others): it counts
// against the room the IDE gives the task's recursion (32 levels, or what attribute 'estimated-stack-usage' holds),
// faulting CALL_DEPTH at the same call as the bytecode; and it faults STACK_OVERFLOW rather than run off the stack.
struct Level {
    Ctx& c;
    Level(Ctx& c_, uint32_t at) : c(c_) {
        if (c.calls_left == 0) fault(c, CALL_DEPTH, at);
        if (c.stack_low && stack_now() < c.stack_low) fault(c, STACK_OVERFLOW, at);
        --c.calls_left;
    }
    ~Level() { ++c.calls_left; }
    Level(const Level&) = delete;
    Level& operator=(const Level&) = delete;
};

// A body with large variables of its own: a fault rather than the memory below the stack. The IDE gives a task the stack
// its program needs; this holds where it cannot know (a C++ block's own calls).
inline void stack_room(Ctx& c, uint32_t at) {
    if (c.stack_low && stack_now() < c.stack_low) fault(c, STACK_OVERFLOW, at);
}

// Every loop back-edge and call: the Gate and the time limit (design 6.1).
inline void loop_point(Ctx& c) {
    if (--c.budget == 0 || (*c.waiting & c.concerns)) c.svc->loop_point(c);
}

// ---- integer arithmetic with ModBee's results where C++ leaves it undefined (IEC versus CODESYS decisions)
template <class T> inline T div(Ctx& c, T a, T b, uint32_t at) {
    if (b == 0) fault(c, DIV0, at);
    if (T(-1) < T(0) && b == T(-1)) return T(T(0) - a);   // the most negative value divided by -1 wraps
    return T(a / b);
}
template <class T> inline T mod(Ctx& c, T a, T b, uint32_t at) {
    if (b == 0) fault(c, DIV0, at);
    if (T(-1) < T(0) && b == T(-1)) return T(0);
    return T(a % b);
}
// Shifts by the type's width or more give 0 (and a rotate by n takes n modulo the width).
// a divided by d > 0, rounded down (a date before 1970 is a negative number)
inline int64_t floordiv(int64_t a, int64_t d) { const int64_t q = a / d; return (a % d != 0 && a < 0) ? q - 1 : q; }
// a modulo d > 0, from 0 to d - 1 also for a negative a
inline int64_t floormod(int64_t a, int64_t d) { return ((a % d) + d) % d; }
template <class T> inline T min(T a, T b) { return b < a ? b : a; }
template <class T> inline T max(T a, T b) { return b > a ? b : a; }
template <class T> inline T abs(T a) { return a < T(0) ? T(-a) : a; }

// MOD as ST has it: a divisor 0 gives 0 (IEC 61131-3 Table 29 e), the most negative MOD -1 gives 0.
template <class T> inline T mod0(T a, T b) { return (b == 0 || (T(-1) < T(0) && b == T(-1))) ? T(0) : T(a % b); }

template <class T> inline T shl(T v, uint64_t n) { return n >= sizeof(T) * 8 ? T(0) : T(v << n); }
template <class T> inline T shr(T v, uint64_t n) { return n >= sizeof(T) * 8 ? T(0) : T(v >> n); }
template <class T> inline T rol(T v, uint64_t n) {
    const unsigned w = sizeof(T) * 8, k = static_cast<unsigned>(n % w);
    return k ? T((v << k) | (v >> (w - k))) : v;
}
template <class T> inline T ror(T v, uint64_t n) {
    const unsigned w = sizeof(T) * 8, k = static_cast<unsigned>(n % w);
    return k ? T((v >> k) | (v << (w - k))) : v;
}

// REAL or LREAL to an integer, as the VM's F2I (nearest, ties to even: an explicit conversion) and FTRUNC (toward
// zero: TRUNC and an implicit one): an int64, saturating, NaN gives 0. f2u is ULINT and LWORD: from 2^63 up it is
// 2^63 more than the int64 of the value less 2^63, so from 2^64 up the largest ULINT.
inline int64_t f2i(double f, bool round) {
    if (f != f) return 0;
    if (f >= 9223372036854775808.0) return INT64_MAX;
    if (f <= -9223372036854775808.0) return INT64_MIN;
    // rint: the nearest, ties to even in the rounding mode nothing changes (the S3's C library has no roundeven)
    return static_cast<int64_t>(round ? __builtin_rint(f) : __builtin_trunc(f));
}
inline uint64_t f2u(double f, bool round) {
    const bool c = f >= 9223372036854775808.0;
    return static_cast<uint64_t>(f2i(c ? f - 9223372036854775808.0 : f, round)) ^ (static_cast<uint64_t>(c) << 63);
}

// An ARRAY dimension's index, checked: the element's place from the lower bound.
__attribute__((always_inline)) inline size_t index32(Ctx& c, int32_t i, int32_t lo, int32_t hi, uint32_t at) {
    if (i < lo || i > hi) fault(c, BOUNDS, at);
    return static_cast<size_t>(static_cast<uint32_t>(i) - static_cast<uint32_t>(lo));
}
__attribute__((always_inline)) inline size_t index(Ctx& c, int64_t i, int64_t lo, int64_t hi, uint32_t at) {
    if (i < lo || i > hi) fault(c, BOUNDS, at);
    return static_cast<size_t>(i - lo);
}

// A BOOL AT %I*, %Q*, %M* (IEC 61131-3 6.5.5.4): its address, which VAR_CONFIG gives each instance, a byte's offset in
// the image or 0x80000000 | (offset * 8 + bit) for one bit.
inline uint8_t at_bit(Ctx& ctx, uint32_t a) {
    return (a & 0x80000000u) ? (uint8_t)((ctx.ram[(a & 0x7fffffffu) >> 3] >> (a & 7u)) & 1u) : ctx.ram[a];
}
inline void at_bit_set(Ctx& ctx, uint32_t a, uint8_t v) {
    if (!(a & 0x80000000u)) { ctx.ram[a] = v; return; }
    uint8_t& b = ctx.ram[(a & 0x7fffffffu) >> 3];
    b = (uint8_t)(v ? (b | (1u << (a & 7u))) : (b & ~(1u << (a & 7u))));
}

// A call to another unit: the function in its link slot (design 4.3).
template <class F> inline F far(Ctx& c, uint16_t slot) { return reinterpret_cast<F>(c.link[slot]); }
// Read-only data of another unit (the ANY descriptors, in the unit TYPES): its address in its link slot.
template <class T> inline const T* data(Ctx& c, uint16_t slot) { return static_cast<const T*>(c.link[slot]); }

// A call of the method of the instance's own type (design 4.3): the type number, the first member of the instance,
// picks the type's row of the link table; `m` is the method's place in every row. A type number no row has is a
// fault, as the bytecode's dispatch without a matching type.
template <class F> struct Method;
template <class R, class... A> struct Method<R (*)(Ctx&, void*, A...)> {
    static R call(Ctx& c, void* obj, uint16_t m, uint32_t at, A... a) {
        if (!obj) fault(c, NULL_REF, at);
        const uint16_t t = *static_cast<const uint16_t*>(obj);
        if (t == 0 || t >= c.vt[0] || m >= c.vt[t + 1] - c.vt[t]) fault(c, NULL_REF, at);
        return reinterpret_cast<R (*)(Ctx&, void*, A...)>(c.link[c.vt[t] + m])(c, obj, a...);
    }
};

// A function's STRING, structure or array result: the caller's, until the end of the statement that calls it.
template <class T> struct Tmp { T v{}; T& ref() { return v; } };

// The largest of sizes, as a constant (a structure with relative locations holds its members' bytes).
constexpr size_t max_of(size_t a) { return a; }
template <class... R> constexpr size_t max_of(size_t a, size_t b, R... r) { return max_of(a > b ? a : b, r...); }

// An ARRAY[*] parameter (IEC 61131-3 6.5.3): the first element of the array given, and each dimension's bounds.
template <class T, int D> struct Open { T* p; int32_t b[2 * D]; };

// CODESYS's ANY (__SYSTEM.AnyType), as ModBee's codegen.ts describe writes it: the value's address and its descriptor.
// A descriptor: class (TYPE_CLASS), size, elements, stride, class of the elements, the element type's description, the
// variable's name and its type's name. A structure's description lists its members (class | element class << 8 |
// string capacity << 16 in cls); an enumeration with attribute 'to_string', its values and texts.
struct TypeDesc;
struct AnyDesc { uint32_t cls, size, n, stride, elcls; const TypeDesc* type; const char* name; const char* tname; };
struct MemberDesc { const char* name; const char* tname; const TypeDesc* type; uint32_t offset, n, size, elsize, stride, cls; };
struct EnumText { int64_t value; const char* text; };
struct TypeDesc { const char* name; uint32_t size, members, values; const MemberDesc* m; const EnumText* e; };
struct Any { void* p; const AnyDesc* d; };

// A bit (%QX0.2, a bit member) given to a BOOL in-out: the callee works on b, the bit gets it back at the end of the
// statement (a function) or of the block call's braces (a block, whose in-out is only reached inside its call)
struct BitIo {
    uint8_t* p; uint8_t m; uint8_t b;
    BitIo(uint8_t* p_, int bit) : p(p_), m((uint8_t)(1u << bit)), b((uint8_t)((*p_ & m) != 0)) {}
    ~BitIo() { *p = (uint8_t)(b ? (*p | m) : (*p & ~m)); }
    BitIo(const BitIo&) = delete;
    uint8_t& ref() { return b; }
};

// NOT Q => x on a function's or method's BOOL output: the callee writes b, x gets its negation when the statement ends
struct NotOut {
    uint8_t* d; uint8_t b = 0;
    explicit NotOut(uint8_t* d_) : d(d_) {}
    ~NotOut() { *d = !b; }
    NotOut(const NotOut&) = delete;
    uint8_t& ref() { return b; }
};

// A pointer or reference, checked before it is followed.
template <class T> inline T* deref(Ctx& c, T* p, uint32_t at) {
    if (!p) fault(c, NULL_REF, at);
    return p;
}

// Bytes, without the C library where the chip's ROM has its own (the compiler turns these into memcpy/memset calls
// the IDE links to the ROM's).
// BCD (the bytecode's genBcd): -1 when a 4-bit digit is above 9, or the number is negative or too long
inline bool bcd_ok(uint64_t v, int bytes) {
  uint64_t mask = 0;
  for (int i = 0; i < bytes; i++) mask = (mask << 8) | 0x88u;
  return ((v & ((v << 1) | (v << 2))) & mask) == 0;
}
inline int64_t bcd_decode(uint64_t v, int digits) {
  if (!bcd_ok(v, digits / 2)) return -1;
  int64_t r = 0, p = 1;
  for (int i = 0; i < digits; i++, p *= 10) r += (int64_t)((v >> (4 * i)) & 15u) * p;
  return r;
}
inline int64_t bcd_encode(int64_t v, int digits) {
  int64_t top = 1;
  for (int i = 0; i < digits; i++) top *= 10;
  if (v < 0 || v > top - 1) return -1;
  uint64_t r = 0;
  for (int i = 0; i < digits; i++, v /= 10) r |= (uint64_t)(v % 10) << (4 * i);
  return (int64_t)r;
}
// days since 1970-01-01 and back (H. Hinnant's days_from_civil and civil_from_days, as the bytecode writes them)
inline int64_t days_from_civil(int64_t y, int64_t m, int64_t d) {
  const int64_t y2 = y - (m <= 2), era = (y2 - 399 * (y2 < 0)) / 400, yoe = y2 - era * 400;
  const int64_t doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
  return era * 146097 + (yoe * 365 + yoe / 4 - yoe / 100 + doy) - 719468;
}
inline void civil_from_days(int64_t days, int64_t& year, int64_t& month, int64_t& day) {
  const int64_t z = days + 719468, era = (z - 146096 * (z < 0)) / 146097, doe = z - era * 146097;
  const int64_t yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  const int64_t doy = doe - (365 * yoe + yoe / 4 - yoe / 100), mp = (5 * doy + 2) / 153;
  month = mp + 3 - 12 * (mp >= 10);
  day = doy - (153 * mp + 2) / 5 + 1;
  year = yoe + era * 400 + (month <= 2);
}
// bytes turned around (TO_BIG_ENDIAN and FROM_BIG_ENDIAN)
template <class T> inline T bswap(T v) {
  T r;
  const unsigned char* s = reinterpret_cast<const unsigned char*>(&v);
  unsigned char* d = reinterpret_cast<unsigned char*>(&r);
  for (size_t i = 0; i < sizeof(T); i++) d[i] = s[sizeof(T) - 1 - i];
  return r;
}
inline void copy(void* d, const void* s, size_t n) { __builtin_memmove(d, s, n); }
inline void zero(void* d, size_t n) { __builtin_memset(d, 0, n); }
// Element i, counted through all D dimensions, of an array: also in a constant expression, where no index leaves its row.
template <int D, class T, size_t N> constexpr auto& at(T (&a)[N], size_t i) {
  if constexpr (D == 1) return a[i];
  else {
    constexpr size_t n = sizeof(T) / sizeof(at<D - 1>(a[0], 0));
    return at<D - 1>(a[i / n], i % n);
  }
}
// A text in a constant object's string (const-init.ts), of at most `cap` characters; the object starts zeroed.
template <class C, class L> constexpr void text(C* d, size_t cap, const L* s) {
  size_t i = 0;
  for (; i < cap && s[i]; i++) d[i] = static_cast<C>(s[i]);
  d[i] = 0;
}

}  // namespace plc
