// The ModBee helpers (design 6.4): the STRING and WSTRING functions and the REAL and LREAL functions of the
// `modbee` output, out of line, compiled once per CPU family and stored as one unit. Program units call them
// through their link slots (plc::far), so no program unit holds a copy. A REAL function is computed in double and
// rounded to REAL, as ModBee's VM computes it (vm.cpp: std::sin on the double; vm.ts: Math.sin, then Math.fround).
#pragma once
#include <stdint.h>
#include "modbee_str.h"

// The memory of __NEW: places one after the other, each a head of 8 bytes, then its data. Zeroed it is one free place.
void* plc_m_new(uint8_t* pool, uint32_t size, int64_t count, uint32_t each, uint32_t no);   // zeroed; null: no room
uint32_t plc_m_drop(uint8_t* pool, uint32_t size, void* at, uint32_t* bytes);                // its number, once; 0: none
void plc_m_free(void* at);
char* plc_str_assign_s(char* d, uint32_t cap, const char* s);
uint16_t* plc_str_assign_w(uint16_t* d, uint32_t cap, const uint16_t* s);
char* plc_str_concat_s(char* d, uint32_t cap, const char* a, const char* b);
uint16_t* plc_str_concat_w(uint16_t* d, uint32_t cap, const uint16_t* a, const uint16_t* b);
char* plc_str_left_s(char* d, uint32_t cap, const char* s, int64_t k);
uint16_t* plc_str_left_w(uint16_t* d, uint32_t cap, const uint16_t* s, int64_t k);
char* plc_str_right_s(char* d, uint32_t cap, const char* s, int64_t k);
uint16_t* plc_str_right_w(uint16_t* d, uint32_t cap, const uint16_t* s, int64_t k);
char* plc_str_mid_s(char* d, uint32_t cap, const char* s, int64_t l, int64_t p);
uint16_t* plc_str_mid_w(uint16_t* d, uint32_t cap, const uint16_t* s, int64_t l, int64_t p);
int64_t plc_str_find_s(const char* a, const char* b);
int64_t plc_str_find_w(const uint16_t* a, const uint16_t* b);
char* plc_str_insert_s(char* d, uint32_t cap, const char* a, const char* b, int64_t p);
uint16_t* plc_str_insert_w(uint16_t* d, uint32_t cap, const uint16_t* a, const uint16_t* b, int64_t p);
char* plc_str_del_s(char* d, uint32_t cap, const char* s, int64_t l, int64_t p);
uint16_t* plc_str_del_w(uint16_t* d, uint32_t cap, const uint16_t* s, int64_t l, int64_t p);
char* plc_str_replace_s(char* d, uint32_t cap, const char* a, const char* b, int64_t l, int64_t p);
uint16_t* plc_str_replace_w(uint16_t* d, uint32_t cap, const uint16_t* a, const uint16_t* b, int64_t l, int64_t p);
const char* plc_str_smin_s(const char* a, const char* b);
const uint16_t* plc_str_smin_w(const uint16_t* a, const uint16_t* b);
const char* plc_str_smax_s(const char* a, const char* b);
const uint16_t* plc_str_smax_w(const uint16_t* a, const uint16_t* b);
int plc_str_cmp_s(const char* a, const char* b);
int plc_str_cmp_w(const uint16_t* a, const uint16_t* b);
uint32_t plc_str_len_s(const char* s);
uint32_t plc_str_len_w(const uint16_t* s);
uint16_t* plc_str_widen(uint16_t* d, uint32_t cap, const char* s);
char* plc_str_narrow(char* d, uint32_t cap, const uint16_t* s);
char* plc_str_from_uint(char* d, uint32_t cap, uint64_t v);
char* plc_str_from_int(char* d, uint32_t cap, int64_t v);
char* plc_str_from_real(char* d, uint32_t cap, double v, int prec);
char* plc_str_from_temporal(char* d, uint32_t cap, plc::str::Temporal k, int64_t v);
uint64_t plc_str_to_int(const char* s);
double plc_str_to_real(const char* s);
uint8_t plc_str_to_bool(const char* s);
int64_t plc_str_to_temporal(const char* s, plc::str::Temporal k);
float plc_m_sqrt_r(float x);
double plc_m_sqrt_l(double x);
float plc_m_sin_r(float x);
double plc_m_sin_l(double x);
float plc_m_cos_r(float x);
double plc_m_cos_l(double x);
float plc_m_tan_r(float x);
double plc_m_tan_l(double x);
float plc_m_asin_r(float x);
double plc_m_asin_l(double x);
float plc_m_acos_r(float x);
double plc_m_acos_l(double x);
float plc_m_atan_r(float x);
double plc_m_atan_l(double x);
float plc_m_exp_r(float x);
double plc_m_exp_l(double x);
float plc_m_log_r(float x);
double plc_m_log_l(double x);
float plc_m_log10_r(float x);
double plc_m_log10_l(double x);
float plc_m_pow_r(float a, float b);
double plc_m_pow_l(double a, double b);
float plc_m_atan2_r(float a, float b);
double plc_m_atan2_l(double a, double b);
