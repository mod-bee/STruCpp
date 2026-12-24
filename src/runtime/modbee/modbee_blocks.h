// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// What the C++ blocks of libraries use (an OpenPLC library's .cpp blocks): the part of the STruC++ runtime they name,
// on the `modbee` writer's plain data: a variable is its value, a STRING(n) is char[n + 1], a structure has the
// natural layout. The writer's binding of a library's blocks (ModbeeOutput.cppBlocks) includes it after modbee_plc.h.
// Unlike the program's code, a library may use std:: and the heap.
#pragma once
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <map>
// (<cstddef> says which C++ library this is; one without threads has no std::mutex)
#if defined(__GLIBCXX__) ? defined(_GLIBCXX_HAS_GTHREADS) : !(defined(_LIBCPP_HAS_THREADS) && !_LIBCPP_HAS_THREADS) && !defined(_LIBCPP_HAS_NO_THREADS)
#include <mutex>
#define MODBEE_BLOCKS_LOCK std::mutex
#endif
#include <set>
#include <string>
#include <type_traits>
#include <unordered_map>

#include "modbee_plc.h"

namespace strucpp {

using BOOL_t = bool;
using SINT_t = int8_t; using INT_t = int16_t; using DINT_t = int32_t; using LINT_t = int64_t;
using USINT_t = uint8_t; using UINT_t = uint16_t; using UDINT_t = uint32_t; using ULINT_t = uint64_t;
using BYTE_t = uint8_t; using WORD_t = uint16_t; using DWORD_t = uint32_t; using LWORD_t = uint64_t;
using REAL_t = float; using LREAL_t = double;
using TIME_t = int64_t; using DATE_t = int64_t; using TOD_t = int64_t; using DT_t = int64_t;  // ns, days, ns, ns
using LTIME_t = int64_t;
using XWORD_t = uint64_t;  // holds a pointer of any host

constexpr int64_t NS_PER_US = 1000, NS_PER_MS = 1000000, NS_PER_S = 1000000000, NS_PER_DAY = 86400000000000;

template <typename T>
class IECVar {
public:
    using value_type = T;
    IECVar() = default;
    constexpr IECVar(T v) : value_(v) {}
    T get() const { return value_; }
    void set(T v) { value_ = v; }
    operator T() const { return value_; }
    IECVar& operator=(T v) { value_ = v; return *this; }
    IECVar& operator+=(T v) { value_ = static_cast<T>(value_ + v); return *this; }
    IECVar& operator-=(T v) { value_ = static_cast<T>(value_ - v); return *this; }
    IECVar& operator*=(T v) { value_ = static_cast<T>(value_ * v); return *this; }
    IECVar& operator/=(T v) { value_ = static_cast<T>(value_ / v); return *this; }
    IECVar& operator++() { value_ = static_cast<T>(value_ + 1); return *this; }
    T operator++(int) { const T v = value_; value_ = static_cast<T>(value_ + 1); return v; }
    IECVar& operator--() { value_ = static_cast<T>(value_ - 1); return *this; }
    T operator--(int) { const T v = value_; value_ = static_cast<T>(value_ - 1); return v; }
    T* raw_ptr() { return &value_; }
    const T* raw_ptr() const { return &value_; }
    const T* read_ptr() const { return &value_; }
private:
    T value_;
};

using IEC_BOOL = IECVar<BOOL_t>;
using IEC_SINT = IECVar<SINT_t>; using IEC_INT = IECVar<INT_t>; using IEC_DINT = IECVar<DINT_t>; using IEC_LINT = IECVar<LINT_t>;
using IEC_USINT = IECVar<USINT_t>; using IEC_UINT = IECVar<UINT_t>; using IEC_UDINT = IECVar<UDINT_t>; using IEC_ULINT = IECVar<ULINT_t>;
using IEC_BYTE = IECVar<BYTE_t>; using IEC_WORD = IECVar<WORD_t>; using IEC_DWORD = IECVar<DWORD_t>; using IEC_LWORD = IECVar<LWORD_t>;
using IEC_REAL = IECVar<REAL_t>; using IEC_LREAL = IECVar<LREAL_t>;
using IEC_TIME = IECVar<TIME_t>; using IEC_DATE = IECVar<DATE_t>; using IEC_TOD = IECVar<TOD_t>; using IEC_DT = IECVar<DT_t>;
using IEC_XWORD = IECVar<XWORD_t>;
using IEC_LTIME = IEC_TIME; using IEC_LDATE = IEC_DATE; using IEC_LTOD = IEC_TOD; using IEC_LDT = IEC_DT;

inline int64_t TIME_TO_NS(IEC_TIME t) { return t; }
inline int64_t TIME_TO_US(IEC_TIME t) { return t / NS_PER_US; }
inline int64_t TIME_TO_MS(IEC_TIME t) { return t / NS_PER_MS; }
inline double TIME_TO_S(IEC_TIME t) { return static_cast<double>(t.get()) / NS_PER_S; }
inline IEC_TIME TIME_FROM_MS(int64_t v) { return v * NS_PER_MS; }
inline IEC_TIME TIME_FROM_S(double v) { return static_cast<int64_t>(v * NS_PER_S); }

template <typename E>
class IEC_ENUM_Var {
public:
    using value_type = E;
    using underlying = typename std::underlying_type<E>::type;
    IEC_ENUM_Var() = default;
    constexpr IEC_ENUM_Var(E v) : value_(v) {}
    E get() const { return value_; }
    void set(E v) { value_ = v; }
    operator E() const { return value_; }
    template <typename I, typename = typename std::enable_if<std::is_arithmetic<I>::value>::type>
    explicit operator I() const { return static_cast<I>(value_); }
    IEC_ENUM_Var& operator=(E v) { value_ = v; return *this; }
    E* raw_ptr() { return &value_; }
private:
    E value_;
};
template <typename E> bool operator==(const IEC_ENUM_Var<E>& a, const IEC_ENUM_Var<E>& b) { return a.get() == b.get(); }
template <typename E> bool operator!=(const IEC_ENUM_Var<E>& a, const IEC_ENUM_Var<E>& b) { return a.get() != b.get(); }
template <typename E> bool operator==(const IEC_ENUM_Var<E>& a, E b) { return a.get() == b; }
template <typename E> bool operator!=(const IEC_ENUM_Var<E>& a, E b) { return a.get() != b; }

// STRING(N): the characters up to the first 0.
template <size_t N>
class IECStringVar {
public:
    static constexpr size_t max_length = N;
    size_t length() const { return strnlen(s_, N); }
    size_t size() const { return length(); }
    static constexpr size_t capacity() { return N; }
    bool empty() const { return !s_[0]; }
    const char* c_str() const { return s_; }
    const char* data() const { return s_; }
    char* raw_ptr() { return s_; }
    const IECStringVar& get() const { return *this; }
    char operator[](size_t i) const { return i < N ? s_[i] : '\0'; }
    char& operator[](size_t i) { return s_[i < N ? i : N]; }
    void clear() { s_[0] = 0; }
    void assign(const char* t, size_t n) { if (n > N) n = N; std::memmove(s_, t, n); s_[n] = 0; }
    IECStringVar& operator=(const char* t) { assign(t ? t : "", t ? std::strlen(t) : 0); return *this; }
    template <size_t M> IECStringVar& operator=(const IECStringVar<M>& o) { assign(o.c_str(), o.length()); return *this; }
    IECStringVar& operator=(const IECStringVar& o) { assign(o.c_str(), o.length()); return *this; }
    IECStringVar() = default;
    IECStringVar(const char* t) { *this = t; }
    IECStringVar(const IECStringVar&) = default;
    void sync_length() {}
private:
    char s_[N + 1];
};
template <size_t N> bool operator==(const IECStringVar<N>& a, const char* b) { return !std::strcmp(a.c_str(), b); }
template <size_t N> bool operator!=(const IECStringVar<N>& a, const char* b) { return std::strcmp(a.c_str(), b) != 0; }
template <size_t N, size_t M> bool operator==(const IECStringVar<N>& a, const IECStringVar<M>& b) { return !std::strcmp(a.c_str(), b.c_str()); }
template <size_t N, size_t M> bool operator!=(const IECStringVar<N>& a, const IECStringVar<M>& b) { return std::strcmp(a.c_str(), b.c_str()) != 0; }
using IEC_STRING = IECStringVar<254>;

// ARRAY[Lo..Hi], indexed by the declared range.
template <typename T, int Lo, int Hi>
class Array1D {
public:
    T& operator[](int i) { return a_[i - Lo]; }
    const T& operator[](int i) const { return a_[i - Lo]; }
    static constexpr int lower_bound(int = 1) { return Lo; }
    static constexpr int upper_bound(int = 1) { return Hi; }
    static constexpr size_t size() { return static_cast<size_t>(Hi - Lo + 1); }
private:
    T a_[Hi - Lo + 1];
};

// ARRAY[*] parameter.
template <typename T>
class ArrayView1D {
public:
    ArrayView1D() = default;
    ArrayView1D(T* first, int32_t lo, int32_t hi) : first_(first), lo_(lo), hi_(hi) {}
    T& operator[](int32_t i) const { return first_[i - lo_]; }
    T& at(int32_t i) const { return first_[(i < lo_ ? lo_ : i > hi_ ? hi_ : i) - lo_]; }
    int32_t lower_bound(int = 1) const { return lo_; }
    int32_t upper_bound(int = 1) const { return hi_; }
    size_t size() const { return first_ && hi_ >= lo_ ? static_cast<size_t>(hi_ - lo_ + 1) : 0; }
    T* data() const { return first_; }
private:
    T* first_ = nullptr;
    int32_t lo_ = 0, hi_ = -1;
};

// ---------------------------------------------------------------- ANY
enum TYPE_CLASS : uint32_t {
    TYPE_BOOL = 0, TYPE_BIT = 1, TYPE_BYTE = 2, TYPE_WORD = 3, TYPE_DWORD = 4, TYPE_LWORD = 5, TYPE_SINT = 6, TYPE_INT = 7, TYPE_DINT = 8, TYPE_LINT = 9,
    TYPE_USINT = 10, TYPE_UINT = 11, TYPE_UDINT = 12, TYPE_ULINT = 13, TYPE_REAL = 14, TYPE_LREAL = 15, TYPE_STRING = 16, TYPE_WSTRING = 17, TYPE_TIME = 18,
    TYPE_DATE = 19, TYPE_DATEANDTIME = 20, TYPE_TIMEOFDAY = 21, TYPE_POINTER = 22, TYPE_REFERENCE = 23, TYPE_SUBRANGE = 24, TYPE_ENUM = 25, TYPE_ARRAY = 26,
    TYPE_PARAMS = 27, TYPE_USERDEF = 28, TYPE_NONE = 29, TYPE_ANY = 30, TYPE_ANYBIT = 31, TYPE_ANYDATE = 32, TYPE_ANYINT = 33, TYPE_ANYNUM = 34,
    TYPE_ANYREAL = 35, TYPE_LAZY = 36, TYPE_LTIME = 37, TYPE_BITCONST = 38,
};
struct TypeDesc;
struct EnumValueDesc { int64_t VALUE; const char* NAME; };
struct EnumDesc { const char* NAME; const EnumValueDesc* VALUES; uint16_t COUNT; };
struct MemberDesc {
    const char* NAME;       // as declared
    const char* TYPENAME;
    const TypeDesc* NESTED; // of a structure, or of the elements of an array of them
    uint32_t BYTEOFFSET, NUMELEMENTS, BITSIZE, ELEMBITSIZE, STRIDE;
    TYPE_CLASS TYPECLASS, BASETYPECLASS;
    uint16_t CAP;           // length of a STRING(n)
};
struct TypeDesc { const char* NAME; const MemberDesc* MEMBERS; uint32_t SIZE; uint16_t MEMBERCOUNT; const EnumDesc* ENUMDESC; };
struct IEC_ANY {
    TYPE_CLASS TYPECLASS = TYPE_BOOL;
    uint8_t* PVALUE = nullptr;
    int32_t DISIZE = 0, DICOUNT = 0, DISTRIDE = 0;
    TYPE_CLASS ELEMCLASS = TYPE_BOOL;
    const TypeDesc* TYPEDESC = nullptr;
    const char* NAME = nullptr;  // null: not a variable
    const char* TYPENAME = nullptr;
    int32_t count() const { return DICOUNT; }
    bool wired() const { return PVALUE != nullptr && DICOUNT > 0; }
    uint8_t* at(int32_t i) const { return PVALUE + static_cast<size_t>(i) * static_cast<size_t>(DISTRIDE ? DISTRIDE : DISIZE); }
    template <typename T> T& element(int32_t i) const { return *reinterpret_cast<T*>(at(i)); }
};
inline const char* enum_value_name(const EnumDesc* d, int64_t v) {
    for (uint16_t i = 0; d && i < d->COUNT; i++) if (d->VALUES[i].VALUE == v) return d->VALUES[i].NAME;
    return nullptr;
}
inline const EnumDesc* any_enum_desc(const IEC_ANY& a) { return a.ELEMCLASS == TYPE_ENUM && a.TYPEDESC ? a.TYPEDESC->ENUMDESC : nullptr; }
inline const EnumDesc* member_enum_desc(const MemberDesc& m) { return m.BASETYPECLASS == TYPE_ENUM && m.NESTED ? m.NESTED->ENUMDESC : nullptr; }

}  // namespace strucpp

namespace modbee_blocks {

// An ANY argument as the STruC++ runtime's IEC_ANY. Its texts and type descriptors are copies the library keeps for
// ever, equal ones once (a block may keep them, and the program's own go with its version).
struct Pool {
#if defined(MODBEE_BLOCKS_LOCK)
    MODBEE_BLOCKS_LOCK lock;
#else
    // A bare-metal toolchain has no std::mutex (its libstdc++ knows no threads). None is needed on a controller: an
    // argument is made in the task that calls the block, which has the program's data to itself then.
    struct { void lock() {} void unlock() {} } lock;
#endif
    std::set<std::string> texts;
    std::map<std::string, const strucpp::TypeDesc*> types;  // by content
    // The arguments' descriptors met so far, by their address: constants of the program, so each is converted once.
    // Only for the version `version` of the program: another may have others at the same places.
    std::unordered_map<const plc::AnyDesc*, strucpp::IEC_ANY> seen;
    uint32_t version = 0;
};
inline Pool the_pool;   // (one library, one source: made as the library starts)

inline const char* text(Pool& pl, const char* s) { return s ? pl.texts.insert(s).first->c_str() : nullptr; }

inline void key(const plc::TypeDesc* t, std::string& out) {  // everything a type descriptor says
    const auto put = [&](const void* p, size_t n) { out.append(static_cast<const char*>(p), n); };
    const auto str = [&](const char* s) { out += s ? s : "\x01"; out += '\0'; };
    str(t->name);
    put(&t->size, sizeof t->size); put(&t->members, sizeof t->members); put(&t->values, sizeof t->values);
    for (uint32_t i = 0; i < t->members; i++) {
        const plc::MemberDesc& m = t->m[i];
        str(m.name); str(m.tname);
        put(&m.offset, 6 * sizeof(uint32_t));
        out += m.type ? '{' : '-';
        if (m.type) { key(m.type, out); out += '}'; }
    }
    for (uint32_t i = 0; i < t->values; i++) { put(&t->e[i].value, sizeof t->e[i].value); str(t->e[i].text); }
}

inline const strucpp::TypeDesc* type(Pool& pl, const plc::TypeDesc* p) {
    using namespace strucpp;
    if (!p) return nullptr;
    std::string k;
    key(p, k);
    auto it = pl.types.find(k);
    if (it != pl.types.end()) return it->second;
    auto* t = new TypeDesc{text(pl, p->name), nullptr, p->size, static_cast<uint16_t>(p->members), nullptr};
    if (p->members) {
        auto* m = new MemberDesc[p->members];
        for (uint32_t i = 0; i < p->members; i++) {
            const plc::MemberDesc& s = p->m[i];
            m[i] = MemberDesc{text(pl, s.name), text(pl, s.tname), type(pl, s.type), s.offset, s.n, s.size * 8, s.elsize * 8, s.stride,
                              static_cast<TYPE_CLASS>(s.cls & 0xFF), static_cast<TYPE_CLASS>(s.cls >> 8 & 0xFF), static_cast<uint16_t>(s.cls >> 16)};
        }
        t->MEMBERS = m;
    }
    if (p->values) {
        auto* v = new EnumValueDesc[p->values];
        for (uint32_t i = 0; i < p->values; i++) v[i] = EnumValueDesc{p->e[i].value, text(pl, p->e[i].text)};
        t->ENUMDESC = new EnumDesc{t->NAME, v, static_cast<uint16_t>(p->values)};
    }
    pl.types.emplace(std::move(k), t);
    return t;
}

inline strucpp::IEC_ANY any(const plc::Ctx& ctx, const plc::Any& a) {
    using namespace strucpp;
    IEC_ANY r;
    if (!a.d) return r;
    Pool& pl = the_pool;
    struct Guard {
        decltype(pl.lock)& l;
        explicit Guard(decltype(pl.lock)& x) : l(x) { l.lock(); }
        ~Guard() { l.unlock(); }
    } g(pl.lock);
    if (pl.version != ctx.version) { pl.seen.clear(); pl.version = ctx.version; }
    const auto had = pl.seen.find(a.d);
    if (had != pl.seen.end()) {
        r = had->second;
        r.PVALUE = static_cast<uint8_t*>(a.p);
        return r;
    }
    r.TYPECLASS = static_cast<TYPE_CLASS>(a.d->cls);
    r.DISIZE = static_cast<int32_t>(a.d->size);
    r.DICOUNT = static_cast<int32_t>(a.d->n);
    r.DISTRIDE = static_cast<int32_t>(a.d->stride);
    r.ELEMCLASS = static_cast<TYPE_CLASS>(a.d->elcls);
    r.TYPEDESC = type(pl, a.d->type);
    r.NAME = a.d->name && *a.d->name ? text(pl, a.d->name) : nullptr;
    r.TYPENAME = text(pl, a.d->tname);
    pl.seen.emplace(a.d, r);
    r.PVALUE = static_cast<uint8_t*>(a.p);
    return r;
}

}  // namespace modbee_blocks
