// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Numbers to and from decimal text for STruC++'s `modbee` output, without the C library. The helpers are a unit in a
// controller's store (modbee-plc LEAN-RUNTIME-DESIGN.md 6.4), linked for its address with no writable data: newlib's
// snprintf and strtod keep their state in the firmware's (`__getreent`), which a unit cannot reach. Both are exact,
// so they give what any correct C library gives: digits41 what printf's "%.40e" gives, decimal_to_double what strtod
// gives for a decimal number.
#pragma once
#include <stdint.h>

namespace plc {
namespace num {

// v > 0 and finite: its first 41 significant digits ('0' to '9'), rounded to nearest with ties to even, in g[0..40],
// and the power of ten of g[0] in *ex (v is g[0].g[1]... times 10 to *ex).
inline void digits41(double v, char* g, int* ex) {
    uint64_t bits;
    __builtin_memcpy(&bits, &v, 8);
    int be = static_cast<int>((bits >> 52) & 0x7FF);
    uint64_t m = bits & 0xFFFFFFFFFFFFFull;
    if (be) m |= 1ull << 52; else be = 1;
    const int e2 = be - 1075;   // v = m * 2^e2
    // v = N * 10^d10, N a whole number: m * 2^e2, or for e2 < 0 m * 5^-e2 (and d10 = e2)
    uint32_t w[84] = {static_cast<uint32_t>(m), static_cast<uint32_t>(m >> 32)};
    int n = 2, d10 = 0;
    if (e2 > 0) {
        const int words = e2 / 32, b = e2 % 32;
        for (int i = n - 1 + words + 1; i >= 0; i--) {
            const int s = i - words;
            const uint64_t hi = s >= 0 && s < n ? w[s] : 0, lo = s - 1 >= 0 && s - 1 < n ? w[s - 1] : 0;
            w[i] = static_cast<uint32_t>(b ? (hi << b) | (lo >> (32 - b)) : hi);
        }
        n = n + words + 1;
    } else if (e2 < 0) {
        static const uint32_t kPow5[14] = {1, 5, 25, 125, 625, 3125, 15625, 78125, 390625, 1953125, 9765625, 48828125, 244140625, 1220703125};
        d10 = e2;
        for (int k = -e2; k > 0;) {
            const int s = k > 13 ? 13 : k;
            uint64_t carry = 0;
            for (int i = 0; i < n; i++) {
                const uint64_t p = static_cast<uint64_t>(w[i]) * kPow5[s] + carry;
                w[i] = static_cast<uint32_t>(p);
                carry = p >> 32;
            }
            if (carry) w[n++] = static_cast<uint32_t>(carry);
            k -= s;
        }
    }
    while (n > 0 && !w[n - 1]) n--;
    // N in decimal: groups of 9 digits, the least significant first
    uint32_t groups[96];
    int ng = 0;
    while (n > 0) {
        uint64_t r = 0;
        for (int i = n - 1; i >= 0; i--) {
            const uint64_t cur = (r << 32) | w[i];
            w[i] = static_cast<uint32_t>(cur / 1000000000u);
            r = cur % 1000000000u;
        }
        groups[ng++] = static_cast<uint32_t>(r);
        while (n > 0 && !w[n - 1]) n--;
    }
    char d[870];
    int L = 0;
    for (int i = ng - 1; i >= 0; i--) {
        char t[9];
        uint32_t x = groups[i];
        for (int k = 8; k >= 0; k--) { t[k] = static_cast<char>('0' + x % 10); x /= 10; }
        int k = 0;
        if (i == ng - 1) while (k < 8 && t[k] == '0') k++;
        for (; k < 9; k++) d[L++] = t[k];
    }
    *ex = L - 1 + d10;
    for (int i = 0; i < 41; i++) g[i] = i < L ? d[i] : '0';
    if (L <= 41) return;
    bool rest = false;
    for (int i = 42; i < L; i++) rest = rest || d[i] != '0';
    if (d[41] > '5' || (d[41] == '5' && (rest || ((g[40] - '0') & 1)))) {
        int i = 40;
        for (; i >= 0 && g[i] == '9'; i--) g[i] = '0';
        if (i >= 0) g[i]++;
        else { g[0] = '1'; ++*ex; }
    }
}

// A decimal number as a binary64, rounded to nearest with ties to even, as a correct strtod rounds it: the method of
// Go's strconv (decimal.go, atof.go): the digits shifted by powers of two in decimal until 53 bits can be read off.
struct Decimal {
    static constexpr int kMax = 800;
    uint8_t d[kMax + 20];   // digits as '0' to '9'
    int nd = 0, dp = 0;     // value: 0.d[0]d[1]... times 10^dp
    bool neg = false, trunc = false;   // trunc: nonzero digits were dropped after d
    void trim() { while (nd > 0 && d[nd - 1] == '0') nd--; if (!nd) dp = 0; }
    void rightShift(unsigned k) {   // divide by 2^k, k <= 60
        int r = 0, w = 0;
        uint64_t n = 0;
        for (; (n >> k) == 0; r++) {
            if (r >= nd) {
                if (!n) { nd = 0; return; }
                while ((n >> k) == 0) { n *= 10; r++; }
                break;
            }
            n = n * 10 + (d[r] - '0');
        }
        dp -= r - 1;
        const uint64_t mask = (uint64_t{1} << k) - 1;
        for (; r < nd; r++) {
            const uint64_t c = d[r] - '0', dig = n >> k;
            n &= mask;
            d[w++] = static_cast<uint8_t>('0' + dig);
            n = n * 10 + c;
        }
        while (n > 0) {
            const uint64_t dig = n >> k;
            n &= mask;
            if (w < kMax) d[w++] = static_cast<uint8_t>('0' + dig);
            else if (dig > 0) trunc = true;
            n *= 10;
        }
        nd = w;
        trim();
    }
    void leftShift(unsigned k) {    // multiply by 2^k, k <= 60
        uint8_t t[kMax + 20];
        int at = kMax + 20;
        uint64_t n = 0;
        for (int r = nd - 1; r >= 0; r--) {
            n += static_cast<uint64_t>(d[r] - '0') << k;
            const uint64_t q = n / 10;
            t[--at] = static_cast<uint8_t>('0' + (n - 10 * q));
            n = q;
        }
        while (n > 0) {
            const uint64_t q = n / 10;
            t[--at] = static_cast<uint8_t>('0' + (n - 10 * q));
            n = q;
        }
        const int len = kMax + 20 - at;
        dp += len - nd;
        nd = len < kMax ? len : kMax;
        for (int i = 0; i < len; i++) {
            if (i < kMax) d[i] = t[at + i];
            else if (t[at + i] != '0') trunc = true;
        }
        trim();
    }
    void shift(int k) {
        if (!nd) return;
        for (; k > 60; k -= 60) leftShift(60);
        for (; k < -60; k += 60) rightShift(60);
        if (k > 0) leftShift(static_cast<unsigned>(k));
        else if (k < 0) rightShift(static_cast<unsigned>(-k));
    }
    bool roundUp(int at) const {
        if (at < 0 || at >= nd) return false;
        if (d[at] == '5' && at + 1 == nd) return trunc || (at > 0 && (d[at - 1] - '0') % 2 == 1);
        return d[at] >= '5';
    }
    uint64_t roundedInteger() const {
        if (dp > 20) return ~uint64_t{0};
        uint64_t v = 0;
        int i = 0;
        for (; i < dp && i < nd; i++) v = v * 10 + (d[i] - '0');
        for (; i < dp; i++) v *= 10;
        return roundUp(dp) ? v + 1 : v;
    }
    double toDouble() {
        static const int kPowtab[9] = {1, 3, 6, 9, 13, 16, 19, 23, 26};
        int exp = 0;
        uint64_t mant = 0;
        bool inf = false;
        if (!nd || dp < -330) { mant = 0; exp = -1023; }
        else if (dp > 310) inf = true;
        else {
            while (dp > 0) { const int k = dp >= 9 ? 27 : kPowtab[dp]; shift(-k); exp += k; }
            while (dp < 0 || (dp == 0 && d[0] < '5')) { const int k = -dp >= 9 ? 27 : kPowtab[-dp]; shift(k); exp -= k; }
            exp--;   // [0.5, 1) to [1, 2)
            if (exp < -1022) { const int k = -1022 - exp; shift(-k); exp += k; }
            if (exp + 1023 >= 2047) inf = true;
            else {
                shift(53);
                mant = roundedInteger();
                if (mant == uint64_t{2} << 52) { mant >>= 1; exp++; if (exp + 1023 >= 2047) inf = true; }
                if (!(mant & (uint64_t{1} << 52))) exp = -1023;
            }
        }
        uint64_t bits = inf ? uint64_t{0x7FF} << 52 : (mant & ((uint64_t{1} << 52) - 1)) | (static_cast<uint64_t>((exp + 1023) & 0x7FF) << 52);
        if (neg) bits |= uint64_t{1} << 63;
        double r;
        __builtin_memcpy(&r, &bits, 8);
        return r;
    }
};

// Reads a decimal number at s: a sign, digits with at most one '.', at least one digit, and an exponent (e or E, a
// sign, digits) if one follows. *end: past what was read (s itself when it is no number). Its value, as strtod's.
inline double decimal_to_double(const char* s, const char** end) {
    Decimal x;
    const char* p = s;
    if (*p == '+' || *p == '-') x.neg = *p++ == '-';
    bool dot = false, any = false;
    for (;; p++) {
        if (*p == '.') { if (dot) break; dot = true; x.dp = x.nd; continue; }
        if (*p < '0' || *p > '9') break;
        any = true;
        if (*p == '0' && x.nd == 0) { x.dp--; continue; }
        if (x.nd < Decimal::kMax) x.d[x.nd++] = static_cast<uint8_t>(*p);
        else if (*p != '0') x.trunc = true;
    }
    if (!any) { if (end) *end = s; return 0.0; }
    if (!dot) x.dp = x.nd;
    if (*p == 'e' || *p == 'E') {
        const char* q = p + 1;
        bool eneg = false;
        if (*q == '+' || *q == '-') eneg = *q++ == '-';
        if (*q >= '0' && *q <= '9') {
            int e = 0;
            for (; *q >= '0' && *q <= '9'; q++) if (e < 100000) e = e * 10 + (*q - '0');
            x.dp += eneg ? -e : e;
            p = q;
        }
    }
    if (end) *end = p;
    x.trim();
    return x.toDouble();
}

}  // namespace num
}  // namespace plc
