// The ModBee helpers: see modbee_helpers.h.
#include "modbee_helpers.h"
#include <math.h>

#if defined(__NEWLIB__)
// On a controller the helpers are a unit in the store, with no writable data of their own (modbee-plc
// LEAN-RUNTIME-DESIGN.md 6.4). newlib's sqrt, asin, acos, atan2, exp, log, log10 and pow set errno, which lives in the
// firmware's per-task state (__getreent) that a unit cannot reach: the functions they wrap are called instead. Their
// results are the same; only errno is not set. sin, cos, tan and atan set no errno. exp and pow report overflow and
// underflow through __math_oflow and __math_uflow (newlib's math_err.c, which sets errno): these give the same results.
extern "C" {
double __ieee754_sqrt(double);
double __ieee754_asin(double);
double __ieee754_acos(double);
double __ieee754_atan2(double, double);
double __ieee754_exp(double);
double __ieee754_log(double);
double __ieee754_log10(double);
double __ieee754_pow(double, double);
double __math_oflow(uint32_t sign) { const double y = 0x1p769; return (sign ? -y : y) * y; }
double __math_uflow(uint32_t sign) { const double y = 0x1p-767; return (sign ? -y : y) * y; }
}
#define PLC_M(f) __ieee754_##f
#else
#define PLC_M(f) __builtin_##f
#endif

char* plc_str_assign_s(char* d, uint32_t cap, const char* s) { return plc::str::assign<char>(d, cap, s); }
uint16_t* plc_str_assign_w(uint16_t* d, uint32_t cap, const uint16_t* s) { return plc::str::assign<uint16_t>(d, cap, s); }
char* plc_str_concat_s(char* d, uint32_t cap, const char* a, const char* b) { return plc::str::concat<char>(d, cap, a, b); }
uint16_t* plc_str_concat_w(uint16_t* d, uint32_t cap, const uint16_t* a, const uint16_t* b) { return plc::str::concat<uint16_t>(d, cap, a, b); }
char* plc_str_left_s(char* d, uint32_t cap, const char* s, int64_t k) { return plc::str::left<char>(d, cap, s, k); }
uint16_t* plc_str_left_w(uint16_t* d, uint32_t cap, const uint16_t* s, int64_t k) { return plc::str::left<uint16_t>(d, cap, s, k); }
char* plc_str_right_s(char* d, uint32_t cap, const char* s, int64_t k) { return plc::str::right<char>(d, cap, s, k); }
uint16_t* plc_str_right_w(uint16_t* d, uint32_t cap, const uint16_t* s, int64_t k) { return plc::str::right<uint16_t>(d, cap, s, k); }
char* plc_str_mid_s(char* d, uint32_t cap, const char* s, int64_t l, int64_t p) { return plc::str::mid<char>(d, cap, s, l, p); }
uint16_t* plc_str_mid_w(uint16_t* d, uint32_t cap, const uint16_t* s, int64_t l, int64_t p) { return plc::str::mid<uint16_t>(d, cap, s, l, p); }
int64_t plc_str_find_s(const char* a, const char* b) { return plc::str::find<char>(a, b); }
int64_t plc_str_find_w(const uint16_t* a, const uint16_t* b) { return plc::str::find<uint16_t>(a, b); }
char* plc_str_insert_s(char* d, uint32_t cap, const char* a, const char* b, int64_t p) { return plc::str::insert<char>(d, cap, a, b, p); }
uint16_t* plc_str_insert_w(uint16_t* d, uint32_t cap, const uint16_t* a, const uint16_t* b, int64_t p) { return plc::str::insert<uint16_t>(d, cap, a, b, p); }
char* plc_str_del_s(char* d, uint32_t cap, const char* s, int64_t l, int64_t p) { return plc::str::del<char>(d, cap, s, l, p); }
uint16_t* plc_str_del_w(uint16_t* d, uint32_t cap, const uint16_t* s, int64_t l, int64_t p) { return plc::str::del<uint16_t>(d, cap, s, l, p); }
char* plc_str_replace_s(char* d, uint32_t cap, const char* a, const char* b, int64_t l, int64_t p) { return plc::str::replace<char>(d, cap, a, b, l, p); }
uint16_t* plc_str_replace_w(uint16_t* d, uint32_t cap, const uint16_t* a, const uint16_t* b, int64_t l, int64_t p) { return plc::str::replace<uint16_t>(d, cap, a, b, l, p); }
const char* plc_str_smin_s(const char* a, const char* b) { return plc::str::smin<char>(a, b); }
const uint16_t* plc_str_smin_w(const uint16_t* a, const uint16_t* b) { return plc::str::smin<uint16_t>(a, b); }
const char* plc_str_smax_s(const char* a, const char* b) { return plc::str::smax<char>(a, b); }
const uint16_t* plc_str_smax_w(const uint16_t* a, const uint16_t* b) { return plc::str::smax<uint16_t>(a, b); }
int plc_str_cmp_s(const char* a, const char* b) { return plc::str::cmp<char>(a, b); }
int plc_str_cmp_w(const uint16_t* a, const uint16_t* b) { return plc::str::cmp<uint16_t>(a, b); }
uint32_t plc_str_len_s(const char* s) { return plc::str::len<char>(s); }
uint32_t plc_str_len_w(const uint16_t* s) { return plc::str::len<uint16_t>(s); }
uint16_t* plc_str_widen(uint16_t* d, uint32_t cap, const char* s) { return plc::str::widen(d, cap, s); }
char* plc_str_narrow(char* d, uint32_t cap, const uint16_t* s) { return plc::str::narrow(d, cap, s); }
char* plc_str_from_uint(char* d, uint32_t cap, uint64_t v) { return plc::str::from_uint(d, cap, v); }
char* plc_str_from_int(char* d, uint32_t cap, int64_t v) { return plc::str::from_int(d, cap, v); }
char* plc_str_from_real(char* d, uint32_t cap, double v, int prec) { return plc::str::from_real(d, cap, v, prec); }
char* plc_str_from_temporal(char* d, uint32_t cap, plc::str::Temporal k, int64_t v) { return plc::str::from_temporal(d, cap, k, v); }
uint64_t plc_str_to_int(const char* s) { return plc::str::to_int(s); }
double plc_str_to_real(const char* s) { return plc::str::to_real(s); }
uint8_t plc_str_to_bool(const char* s) { return plc::str::to_bool(s); }
int64_t plc_str_to_temporal(const char* s, plc::str::Temporal k) { return plc::str::to_temporal(s, k); }
float plc_m_sqrt_r(float x) { return (float)PLC_M(sqrt)((double)x); }
double plc_m_sqrt_l(double x) { return (double)PLC_M(sqrt)((double)x); }
float plc_m_sin_r(float x) { return (float)__builtin_sin((double)x); }
double plc_m_sin_l(double x) { return (double)__builtin_sin((double)x); }
float plc_m_cos_r(float x) { return (float)__builtin_cos((double)x); }
double plc_m_cos_l(double x) { return (double)__builtin_cos((double)x); }
float plc_m_tan_r(float x) { return (float)__builtin_tan((double)x); }
double plc_m_tan_l(double x) { return (double)__builtin_tan((double)x); }
float plc_m_asin_r(float x) { return (float)PLC_M(asin)((double)x); }
double plc_m_asin_l(double x) { return (double)PLC_M(asin)((double)x); }
float plc_m_acos_r(float x) { return (float)PLC_M(acos)((double)x); }
double plc_m_acos_l(double x) { return (double)PLC_M(acos)((double)x); }
float plc_m_atan_r(float x) { return (float)__builtin_atan((double)x); }
double plc_m_atan_l(double x) { return (double)__builtin_atan((double)x); }
float plc_m_exp_r(float x) { return (float)PLC_M(exp)((double)x); }
double plc_m_exp_l(double x) { return (double)PLC_M(exp)((double)x); }
float plc_m_log_r(float x) { return (float)PLC_M(log)((double)x); }
double plc_m_log_l(double x) { return (double)PLC_M(log)((double)x); }
float plc_m_log10_r(float x) { return (float)PLC_M(log10)((double)x); }
double plc_m_log10_l(double x) { return (double)PLC_M(log10)((double)x); }
float plc_m_pow_r(float a, float b) { return (float)PLC_M(pow)((double)a, (double)b); }
double plc_m_pow_l(double a, double b) { return (double)PLC_M(pow)((double)a, (double)b); }
float plc_m_atan2_r(float a, float b) { return (float)PLC_M(atan2)((double)a, (double)b); }
double plc_m_atan2_l(double a, double b) { return (double)PLC_M(atan2)((double)a, (double)b); }

namespace {
// The memory of __NEW: where to look next (Pool), a bit per 8 bytes, set where a place that is taken begins, then the
// places. Zeroed it is one free place.
struct Pool { uint32_t next; uint32_t none; };
// size: the place's bytes, its head included, 0 for the rest of a memory never used; no: 0 free, NO_MORE while its
// FB_Exit runs; left: the bytes at its end that are not asked for.
struct Head { uint32_t size; uint16_t no; uint16_t left; };
constexpr uint16_t NO_MORE = 0xffff;
constexpr uint32_t first(uint32_t size) { return (uint32_t)sizeof(Pool) + (size / 64 + 8) / 8 * 8; }
uint8_t& taken(uint8_t* pool, uint32_t at) { return pool[sizeof(Pool) + at / 64]; }
uint8_t bit(uint32_t at) { return (uint8_t)(1u << (at / 8 % 8)); }
// The place at `at`, its size made sure of: a program that wrote past its own place gets no memory, not a walk outside.
Head* head(uint8_t* pool, uint32_t size, uint32_t at) {
    if (size - at < sizeof(Head)) return nullptr;
    Head* h = reinterpret_cast<Head*>(pool + at);
    if (h->size == 0 && h->no == 0) h->size = size - at;
    return h->size < sizeof(Head) || h->size % 8 || h->size > size - at ? nullptr : h;
}
}
void* plc_m_new(uint8_t* pool, uint32_t size, int64_t count, uint32_t each, uint32_t no) {
    if (count <= 0 || each == 0 || (uint64_t)count > size / each) return nullptr;
    const uint32_t bytes = (uint32_t)count * each, need = (bytes + 7) / 8 * 8 + (uint32_t)sizeof(Head), begin = first(size);
    uint32_t& next = reinterpret_cast<Pool*>(pool)->next;
    if (next < begin || next >= size || next % 8) next = begin;
    // from where the last one was made to the end, then from the beginning to there
    const uint32_t from = next;
    for (uint32_t round = 0, at = from; round < 2; round++, at = begin)
        while (at < (round ? from : size)) {
            Head* h = head(pool, size, at);
            if (!h) break;
            if (h->no == 0) {
                // the free places after it are one with it
                while (at + h->size < size) {
                    const Head* after = head(pool, size, at + h->size);
                    if (!after || after->no != 0) break;
                    if (next == at + h->size) next = at;
                    h->size += after->size;
                }
                if (h->size >= need) {
                    if (h->size > need) { Head* rest = reinterpret_cast<Head*>(pool + at + need); rest->size = h->size - need; rest->no = 0; }
                    *h = {need, (uint16_t)no, (uint16_t)(need - sizeof(Head) - bytes)};
                    taken(pool, at) |= bit(at);
                    next = at + need;
                    __builtin_memset(h + 1, 0, need - sizeof(Head));
                    return h + 1;
                }
            }
            at += h->size;
        }
    return nullptr;
}
uint32_t plc_m_drop(uint8_t* pool, uint32_t size, void* p, uint32_t* bytes) {
    const uintptr_t at = (uintptr_t)p - (uintptr_t)pool - sizeof(Head);
    if (at < first(size) || at >= size || at % 8 || !(taken(pool, (uint32_t)at) & bit((uint32_t)at))) return 0;
    Head* h = static_cast<Head*>(p) - 1;
    if (h->no == 0 || h->no == NO_MORE) return 0;
    const uint32_t no = h->no;
    h->no = NO_MORE;
    *bytes = h->size - (uint32_t)sizeof(Head) - h->left;
    return no;
}
void plc_m_free(uint8_t* pool, void* p) {
    const uint32_t at = (uint32_t)((uint8_t*)p - pool) - (uint32_t)sizeof(Head);
    taken(pool, at) &= (uint8_t)~bit(at);
    (static_cast<Head*>(p) - 1)->no = 0;
}
