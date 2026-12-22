// STRING and WSTRING for STruC++'s `modbee` output: the services of ModBee's bytecode VM (STR_* and WSTR_*,
// modbee-plc runtime/mcu/lib/plcvm/src/vm.cpp strSys), with the same results. A STRING is Windows-1252 bytes, a
// WSTRING UTF-16 code units, each zero-terminated in n+1 places. Every function that makes a string writes it into
// `d` (room for `cap` characters and the 0) and returns `d`; the pieces it is made of are read before they are
// written, except that a later piece may not lie in `d` (the writer gives such a call a buffer of its own).
#pragma once
#include <stdint.h>
#include "modbee_num.h"   // a REAL's exact digits and STRING_TO_REAL, without the C library

namespace plc {

// A string a call makes, where it is used and nowhere else: plc::Buf<char, n>().s lives to the end of the statement.
template <class C, uint32_t N> struct Buf {
    C s[N + 1];
    Buf() {}
};

namespace str {

template <class C> struct P { const C* p; uint32_t n; };

template <class C> inline uint32_t len(const C* s) { uint32_t n = 0; while (s[n]) n++; return n; }

inline uint32_t code(char c) { return static_cast<uint8_t>(c); }
inline uint32_t code(uint16_t c) { return c; }
// -1, 0 or 1: code by code (bytes unsigned), then the shorter first
template <class C> inline int cmp(const C* a, const C* b) {
    for (;; a++, b++) {
        const uint32_t x = code(*a), y = code(*b);
        if (x != y) return x < y ? -1 : 1;
        if (!x) return 0;
    }
}

template <class C> inline C* put(C* d, uint32_t cap, P<C> a, P<C> b = {nullptr, 0}, P<C> c = {nullptr, 0}) {
    const P<C> ps[3] = {a, b, c};
    uint32_t n = 0;
    for (const P<C>& q : ps) {
        const uint32_t k = q.n < cap - n ? q.n : cap - n;
        if (k) __builtin_memmove(d + n, q.p, k * sizeof(C));
        n += k;
    }
    d[n] = 0;
    return d;
}

// an integer argument held between lo and hi
inline uint32_t clampi(int64_t v, int64_t lo, int64_t hi) { return static_cast<uint32_t>(v < lo ? lo : v > hi ? hi : v); }

template <class C> inline C* assign(C* d, uint32_t cap, const C* s) { return put<C>(d, cap, {s, len(s)}); }

// A STRING output or in-out given a STRING of another length: the callee works in a buffer of its own length, whose
// value goes to the caller's string (room for cap characters) when the call's statement ends (IEC 61131-3: an output's
// value is the caller's after the call); an in-out's buffer starts with the caller's value.
template <class C, uint32_t N> struct StrOut {
    C* d; uint32_t cap; C b[N + 1];
    StrOut(C* d_, uint32_t cap_, bool in) : d(d_), cap(cap_) { if (in) assign<C>(b, N, d); else b[0] = 0; }
    ~StrOut() { assign<C>(d, cap, b); }
    StrOut(const StrOut&) = delete;
    C (&ref())[N + 1] { return b; }
};
template <class C> inline C* concat(C* d, uint32_t cap, const C* a, const C* b) { return put<C>(d, cap, {a, len(a)}, {b, len(b)}); }
template <class C> inline C* left(C* d, uint32_t cap, const C* s, int64_t k) {
    const uint32_t ns = len(s), n = clampi(k, 0, 65535) < ns ? clampi(k, 0, 65535) : ns;
    return put<C>(d, cap, {s, n});
}
template <class C> inline C* right(C* d, uint32_t cap, const C* s, int64_t k) {
    const uint32_t ns = len(s), n = clampi(k, 0, 65535) < ns ? clampi(k, 0, 65535) : ns;
    return put<C>(d, cap, {s + (ns - n), n});
}
template <class C> inline C* mid(C* d, uint32_t cap, const C* s, int64_t l, int64_t p) {
    const uint32_t ns = len(s), st = clampi(p, 1, 65536) - 1, n = clampi(l, 0, 65535);
    if (st >= ns) return put<C>(d, cap, {s, 0});
    return put<C>(d, cap, {s + st, n < ns - st ? n : ns - st});
}
template <class C> inline int64_t find(const C* a, const C* b) {
    const uint32_t na = len(a), nb = len(b);
    if (!nb || nb > na) return 0;
    for (uint32_t i = 0; i + nb <= na; i++) {
        uint32_t k = 0;
        while (k < nb && a[i + k] == b[k]) k++;
        if (k == nb) return static_cast<int64_t>(i) + 1;
    }
    return 0;
}
// b after the p-th character of a
template <class C> inline C* insert(C* d, uint32_t cap, const C* a, const C* b, int64_t p) {
    const uint32_t na = len(a), at = clampi(p, 0, 65535) < na ? clampi(p, 0, 65535) : na;
    return put<C>(d, cap, {a, at}, {b, len(b)}, {a + at, na - at});
}
// l characters from position p
template <class C> inline C* del(C* d, uint32_t cap, const C* s, int64_t l, int64_t p) {
    const uint32_t ns = len(s), st0 = clampi(p, 1, 65536) - 1, st = st0 < ns ? st0 : ns;
    const uint32_t en0 = st + clampi(l, 0, 65535), en = en0 < ns ? en0 : ns;
    return put<C>(d, cap, {s, st}, {s + en, ns - en});
}
template <class C> inline C* replace(C* d, uint32_t cap, const C* a, const C* b, int64_t l, int64_t p) {
    const uint32_t na = len(a), st0 = clampi(p, 1, 65536) - 1, st = st0 < na ? st0 : na;
    const uint32_t en0 = st + clampi(l, 0, 65535), en = en0 < na ? en0 : na;
    return put<C>(d, cap, {a, st}, {b, len(b)}, {a + en, na - en});
}

// MIN and MAX of strings: of equal ones the first wins
template <class C> inline const C* smin(const C* a, const C* b) { return cmp(a, b) > 0 ? b : a; }
template <class C> inline const C* smax(const C* a, const C* b) { return cmp(a, b) < 0 ? b : a; }
// a CHAR or WCHAR as a string of one character (0: the empty string)
template <class C> inline C* chr(C* d, uint32_t c) { d[0] = static_cast<C>(c); d[1] = 0; return d; }

// ---- Windows-1252 and UTF-16 (WSTR_FROM_STR, STR_FROM_WSTR)
constexpr uint16_t kCp1252High[32] = {0x20AC, 0, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160,
    0x2039, 0x0152, 0, 0x017D, 0, 0, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A,
    0x0153, 0, 0x017E, 0x0178};
inline uint16_t wideChar(uint8_t b) { return b >= 0x80 && b < 0xA0 && kCp1252High[b - 0x80] ? kCp1252High[b - 0x80] : b; }
// itself up to 0xFF but those Windows-1252 shows otherwise, Windows-1252's own above, '?' for the rest
inline uint8_t narrowChar(uint16_t c) {
    if (c < 0x80 || (c >= 0xA0 && c <= 0xFF)) return static_cast<uint8_t>(c);
    if (c < 0xA0) return kCp1252High[c - 0x80] ? '?' : static_cast<uint8_t>(c);
    for (unsigned k = 0; k < 32; k++) if (kCp1252High[k] == c) return static_cast<uint8_t>(0x80 + k);
    return '?';
}
inline uint16_t* widen(uint16_t* d, uint32_t cap, const char* s) {
    uint32_t n = 0;
    for (; n < cap && s[n]; n++) d[n] = wideChar(static_cast<uint8_t>(s[n]));
    d[n] = 0;
    return d;
}
inline char* narrow(char* d, uint32_t cap, const uint16_t* s) {
    uint32_t n = 0;
    for (; n < cap && s[n]; n++) d[n] = static_cast<char>(narrowChar(s[n]));
    d[n] = 0;
    return d;
}

// ---- numbers and times as text (STR_FROM_INT, _UINT, _REAL, _TIME, _TOD, _DATE, _DT)
inline char* digits(char* t, uint64_t v, int n = 1) {  // v in at least n digits; returns the end
    char k[24];
    int m = 0;
    do { k[m++] = static_cast<char>('0' + v % 10); v /= 10; } while (v);
    for (int i = m; i < n; i++) *t++ = '0';
    while (m) *t++ = k[--m];
    return t;
}
inline char* from_uint(char* d, uint32_t cap, uint64_t v) { char t[24]; *digits(t, v) = 0; return assign<char>(d, cap, t); }
inline char* from_int(char* d, uint32_t cap, int64_t v) {
    char t[24], *e = t;
    if (v < 0) *e++ = '-';
    *digits(e, v < 0 ? 0 - static_cast<uint64_t>(v) : static_cast<uint64_t>(v)) = 0;
    return assign<char>(d, cap, t);
}
// %g-like in `prec` significant digits, rounded half away from zero on the exact value (REAL 7, LREAL 15)
inline char* from_real(char* d, uint32_t cap, double v, int prec) {
    char out[64], *o = out;
    if (v != v) return assign<char>(d, cap, "NaN");
    if (v == __builtin_inf()) return assign<char>(d, cap, "INF");
    if (v == -__builtin_inf()) return assign<char>(d, cap, "-INF");
    if (v == 0) return assign<char>(d, cap, "0");
    char g[48];
    int ex;
    num::digits41(v < 0 ? -v : v, g, &ex);  // 41 significant digits, as printf's "%.40e"
    char m[48];
    for (int i = 0; i < prec; i++) m[i] = g[i];
    if (g[prec] >= '5') {
        int i = prec - 1;
        for (; i >= 0; i--) { if (m[i] == '9') m[i] = '0'; else { m[i]++; break; } }
        if (i < 0) { for (int j = prec - 1; j > 0; j--) m[j] = m[j - 1]; m[0] = '1'; ex++; }
    }
    int k = prec;
    while (k > 1 && m[k - 1] == '0') k--;
    if (v < 0) *o++ = '-';
    if (ex < -4 || ex >= prec) {
        *o++ = m[0];
        if (k > 1) { *o++ = '.'; for (int i = 1; i < k; i++) *o++ = m[i]; }
        *o++ = 'e'; *o++ = ex < 0 ? '-' : '+';
        o = digits(o, static_cast<uint64_t>(ex < 0 ? -ex : ex), 2);
    } else if (ex >= 0) {
        for (int i = 0; i <= ex; i++) *o++ = i < k ? m[i] : '0';
        if (k > ex + 1) { *o++ = '.'; for (int i = ex + 1; i < k; i++) *o++ = m[i]; }
    } else {
        *o++ = '0'; *o++ = '.';
        for (int i = 0; i < -ex - 1; i++) *o++ = '0';
        for (int i = 0; i < k; i++) *o++ = m[i];
    }
    *o = 0;
    return assign<char>(d, cap, out);
}

constexpr int64_t kNsDay = 86400000000000LL;
inline char* civilDate(char* t, int64_t days) {  // yyyy-mm-dd (H. Hinnant's days_from_civil, inverted)
    const int64_t z = days + 719468, era = (z >= 0 ? z : z - 146096) / 146097, doe = z - era * 146097;
    const int64_t yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365, doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    const int64_t mp = (5 * doy + 2) / 153, dd = doy - (153 * mp + 2) / 5 + 1, mm = mp < 10 ? mp + 3 : mp - 9;
    const int64_t y = yoe + era * 400 + (mm <= 2 ? 1 : 0);
    if (y < 0) *t++ = '-';
    t = digits(t, static_cast<uint64_t>(y < 0 ? -y : y), 4); *t++ = '-';
    t = digits(t, static_cast<uint64_t>(mm), 2); *t++ = '-';
    return digits(t, static_cast<uint64_t>(dd), 2);
}
inline char* clockText(char* t, int64_t ns) {  // hh:mm:ss[.fraction], 0 <= ns < a day
    const int64_t s = ns / 1000000000, f = ns % 1000000000;
    t = digits(t, static_cast<uint64_t>(s / 3600), 2); *t++ = ':';
    t = digits(t, static_cast<uint64_t>((s / 60) % 60), 2); *t++ = ':';
    t = digits(t, static_cast<uint64_t>(s % 60), 2);
    if (f) {
        *t++ = '.';
        char* start = t;
        t = digits(t, static_cast<uint64_t>(f), 9);
        while (t > start && t[-1] == '0') t--;
    }
    return t;
}
enum Temporal { TIME = 0, TOD = 1, DATE = 2, DT = 3 };
// the literal of a time or date (IEC 61131-3 6.6.2.5.2 note e); a DATE is days, the others nanoseconds
inline char* from_temporal(char* d, uint32_t cap, Temporal k, int64_t v) {
    char out[64], *t = out;
    if (k == TIME) {
        static const struct { const char* u; int64_t size; } kUnits[] = {
            {"d", kNsDay}, {"h", 3600000000000LL}, {"m", 60000000000LL}, {"s", 1000000000LL}, {"ms", 1000000LL}, {"us", 1000LL}, {"ns", 1}};
        uint64_t r = v < 0 ? 0 - static_cast<uint64_t>(v) : static_cast<uint64_t>(v);
        *t++ = 'T'; *t++ = '#';
        if (!r) { *t++ = '0'; *t++ = 'm'; *t++ = 's'; }
        else {
            if (v < 0) *t++ = '-';
            for (const auto& u : kUnits) {
                const uint64_t size = static_cast<uint64_t>(u.size);
                if (r >= size) {
                    t = digits(t, r / size);
                    for (const char* c = u.u; *c; c++) *t++ = *c;
                    r %= size;
                }
            }
        }
    } else if (k == TOD) {
        *t++ = 'T'; *t++ = 'O'; *t++ = 'D'; *t++ = '#';
        t = clockText(t, ((v % kNsDay) + kNsDay) % kNsDay);
    } else if (k == DATE) {
        *t++ = 'D'; *t++ = '#';
        t = civilDate(t, v);
    } else {
        const int64_t day = (v >= 0 ? v : v - kNsDay + 1) / kNsDay;
        *t++ = 'D'; *t++ = 'T'; *t++ = '#';
        t = civilDate(t, day);
        *t++ = '-';
        t = clockText(t, v - day * kNsDay);
    }
    *t = 0;
    return assign<char>(d, cap, out);
}

// ---- text as numbers and times (STR_TO_INT, _REAL, _BOOL, _TIME, _TOD, _DATE, _DT)
// leading spaces, a sign, decimal digits or 2#, 8#, 16# and their digits, `_` between digits, up to the first other
// character (none: 0), as CODESYS; wraps at 64 bits
inline uint64_t to_int(const char* s) {
    const uint8_t* pa = reinterpret_cast<const uint8_t*>(s);
    const uint32_t na = len(s);
    uint32_t i = 0;
    while (i < na && pa[i] == ' ') i++;
    bool neg = false;
    if (i < na && (pa[i] == '+' || pa[i] == '-')) neg = pa[i++] == '-';
    auto digit = [](uint8_t c) -> int { return c >= '0' && c <= '9' ? c - '0' : (c | 0x20) >= 'a' && (c | 0x20) <= 'f' ? (c | 0x20) - 'a' + 10 : 99; };
    auto number = [&](unsigned base) {
        uint64_t v = 0;
        bool any = false;
        for (; i < na; i++) {
            if (pa[i] == '_' && any && i + 1 < na && digit(pa[i + 1]) < static_cast<int>(base)) continue;
            const int dg = digit(pa[i]);
            if (dg >= static_cast<int>(base)) break;
            v = v * base + static_cast<uint64_t>(dg);
            any = true;
        }
        return v;
    };
    uint64_t v = number(10);
    if (i + 1 < na && pa[i] == '#' && (v == 2 || v == 8 || v == 16) && digit(pa[i + 1]) < static_cast<int>(v)) {
        const unsigned b = static_cast<unsigned>(v);
        i++;
        v = number(b);
    }
    return neg ? 0 - v : v;
}
inline double to_real(const char* s) {
    const uint32_t na = len(s);
    uint32_t i = 0;
    while (i < na && s[i] == ' ') i++;
    const uint32_t st = i;
    if (i < na && (s[i] == '+' || s[i] == '-')) i++;
    const uint32_t d0 = i;
    while (i < na && s[i] >= '0' && s[i] <= '9') i++;
    const uint32_t nInt = i - d0;
    uint32_t nFrac = 0;
    if (i < na && s[i] == '.') {
        const uint32_t f0 = ++i;
        while (i < na && s[i] >= '0' && s[i] <= '9') i++;
        nFrac = i - f0;
        if (!nInt && !nFrac) i = f0 - 1;
    }
    if (!nInt && !nFrac) return 0.0;
    if (i < na && (s[i] == 'e' || s[i] == 'E')) {
        uint32_t j = i + 1;
        if (j < na && (s[j] == '+' || s[j] == '-')) j++;
        const uint32_t e0 = j;
        while (j < na && s[j] >= '0' && s[j] <= '9') j++;
        if (j > e0) i = j;
    }
    char t[300];
    const uint32_t n = i - st < sizeof t - 1 ? i - st : static_cast<uint32_t>(sizeof t - 1);
    for (uint32_t k = 0; k < n; k++) t[k] = s[st + k];
    t[n] = 0;
    return num::decimal_to_double(t, nullptr);
}
// strtod(s) != 0, as C's strtod reads s: white space, a sign, then a decimal number, a hexadecimal one (0x...,
// with p and a binary exponent), INF, INFINITY or NAN (any case); nothing of these: 0
inline bool nonzero(const char* s) {
    while (*s == ' ' || (*s >= '\t' && *s <= '\r')) s++;
    if (*s == '+' || *s == '-') s++;
    if (*s == '+' || *s == '-') return false;   // one sign only
    auto word = [&](const char* w) { uint32_t i = 0; while (w[i] && (s[i] | 0x20) == w[i]) i++; return !w[i]; };
    if (word("inf") || word("nan")) return true;
    auto hex = [](char c) -> int { return c >= '0' && c <= '9' ? c - '0' : (c | 0x20) >= 'a' && (c | 0x20) <= 'f' ? (c | 0x20) - 'a' + 10 : -1; };
    if (s[0] == '0' && (s[1] | 0x20) == 'x' && (hex(s[2]) >= 0 || (s[2] == '.' && hex(s[3]) >= 0))) {
        // the value's highest bit, 2^top, and whether bits follow it; underflow below 2^-1075 (2^-1075 itself rounds
        // to 0, ties to even)
        const char* p = s + 2;
        int64_t first = -1, digits = 0, whole = 0;   // first: the highest set bit, counted from the first digit's top
        bool more = false, dot = false;
        for (;; p++) {
            if (*p == '.' && !dot) { dot = true; whole = digits; continue; }
            const int h = hex(*p);
            if (h < 0) break;
            for (int b = 3; b >= 0; b--)
                if ((h >> b) & 1) { if (first < 0) first = 4 * digits + 3 - b; else more = true; }
            digits++;
        }
        if (!dot) whole = digits;
        const bool found = first >= 0;
        int64_t top = 4 * whole - 1 - first;   // the highest set bit's power of two
        if (!found) return false;
        int64_t e = 0;
        if ((*p | 0x20) == 'p') {
            const char* q = p + 1;
            bool en = false;
            if (*q == '+' || *q == '-') en = *q++ == '-';
            if (*q >= '0' && *q <= '9') { for (; *q >= '0' && *q <= '9'; q++) if (e < 100000) e = e * 10 + (*q - '0'); if (en) e = -e; }
        }
        top += e;
        return top > -1075 || (top == -1075 && more);
    }
    return num::decimal_to_double(s, nullptr) != 0.0;
}
inline uint8_t to_bool(const char* s) {
    while (*s == ' ') s++;
    static const char kTrue[] = "true";
    uint32_t i = 0;
    while (i < 4 && (s[i] | 0x20) == kTrue[i]) i++;
    if (i == 4) { while (s[i] == ' ') i++; if (!s[i]) return 1; }
    return nonzero(s) ? 1 : 0;
}

struct TimeText {
    const char* p;
    static bool digit(char c) { return c >= '0' && c <= '9'; }
    void start() {  // spaces, then a type prefix like TIME#
        while (*p == ' ') p++;
        const char* q = p;
        while ((*q >= 'A' && *q <= 'Z') || (*q >= 'a' && *q <= 'z') || *q == '_') q++;
        if (*q == '#') p = q + 1;
    }
    bool number(int64_t& v) {
        if (!digit(*p)) return false;
        for (v = 0; digit(*p); p++) v = v * 10 + (*p - '0');
        return true;
    }
    bool skip(char c) { if (*p != c) return false; p++; return true; }
    int64_t fraction(int64_t unit) {  // digits behind a decimal point, as a part of unit
        int64_t v = 0, scale = 1;
        if (*p == '.') for (p++; digit(*p); p++) if (scale < 1000000000) { v = v * 10 + (*p - '0'); scale *= 10; }
        return static_cast<int64_t>(static_cast<double>(v) * static_cast<double>(unit) / static_cast<double>(scale));
    }
    bool duration(int64_t& ns) {
        start();
        const bool neg = skip('-');
        if (!neg) skip('+');
        ns = 0;
        static const struct { const char* name; int64_t ns; } units[] = {
            {"ms", 1000000}, {"us", 1000}, {"ns", 1}, {"d", 86400000000000}, {"h", 3600000000000}, {"m", 60000000000}, {"s", 1000000000}};
        do {
            int64_t v, f = 0, scale = 1;
            if (!number(v)) return false;
            if (skip('.')) for (; digit(*p); p++) if (scale < 1000000000) { f = f * 10 + (*p - '0'); scale *= 10; }
            const int64_t* unit = nullptr;
            for (const auto& u : units) {
                const uint32_t n = len(u.name);
                if ((p[0] | 0x20) == u.name[0] && (n == 1 || (p[1] | 0x20) == u.name[1])) { unit = &u.ns; p += n; break; }
            }
            if (!unit) return false;
            ns += v * *unit + (scale > 1 ? f * (*unit / scale) + f * (*unit % scale) / scale : 0);
            skip('_');
        } while (*p && *p != ' ');
        if (neg) ns = -ns;
        return true;
    }
    bool date(int64_t& days) {  // y-m-d, proleptic Gregorian
        int64_t y, m, d;
        if (!number(y) || !skip('-') || !number(m) || !skip('-') || !number(d) || m < 1 || m > 12 || d < 1 || d > 31) return false;
        y -= m <= 2;
        const int64_t era = (y >= 0 ? y : y - 399) / 400, yoe = y - era * 400;
        const int64_t doy = (153 * (m > 2 ? m - 3 : m + 9) + 2) / 5 + d - 1;
        days = era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468;
        return true;
    }
    bool timeOfDay(int64_t& ns) {
        int64_t h, m, sec = 0;
        if (!number(h) || !skip(':') || !number(m)) return false;
        if (skip(':') && !number(sec)) return false;
        ns = ((h * 60 + m) * 60 + sec) * 1000000000;
        if (*p == '.') ns += fraction(1000000000);
        return true;
    }
};
// a time or date from its text; 0 when the text is not one
inline int64_t to_temporal(const char* s, Temporal k) {
    TimeText t{s};
    int64_t v = 0, days = 0;
    bool ok;
    if (k == TIME) ok = t.duration(v);
    else {
        t.start();
        if (k == TOD) ok = t.timeOfDay(v);
        else if (k == DATE) ok = t.date(v);
        else { ok = t.date(days) && t.skip('-') && t.timeOfDay(v); v += days * kNsDay; }
    }
    while (*t.p == ' ') t.p++;
    return ok && !*t.p ? v : 0;
}

}  // namespace str
}  // namespace plc
