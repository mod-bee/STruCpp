// The modbee runtime's own number conversions (modbee_num.h, modbee_str.h) against the C library's: REAL to STRING
// as %.40e, STRING to REAL as strtod, STRING to BOOL as strtod(s) != 0. Written by modbee-num-cpp.test.ts.
#include "modbee_str.h"
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <random>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <random>
#include <cmath>
static long numChecks(long& n, uint64_t seed) {
  std::mt19937_64 r(seed);
  long bad = 0;
  auto checkDigits = [&](double v) {
    if (!(v > 0) || std::isinf(v)) return;
    char ref[80]; snprintf(ref, sizeof ref, "%.40e", v);
    char g[41]; int ex; plc::num::digits41(v, g, &ex);
    char mine[80]; int k = 0; mine[k++] = g[0]; mine[k++] = '.'; for (int i = 1; i < 41; i++) mine[k++] = g[i];
    k += sprintf(mine + k, "e%c%02d", ex < 0 ? '-' : '+', ex < 0 ? -ex : ex);
    n++;
    if (strcmp(ref, mine)) { if (bad++ < 10) printf("digits %a: %s vs %s\n", v, ref, mine); }
  };
  auto checkParse = [&](const char* t) {
    char* e1; double a = strtod(t, &e1); const char* e2; double b = plc::num::decimal_to_double(t, &e2);
    n++;
    if (memcmp(&a, &b, 8) || e1 != e2) { if (bad++ < 10) printf("parse %s: %a vs %a (%ld %ld)\n", t, a, b, (long)(e1 - t), (long)(e2 - t)); }
  };
  for (int i = 0; i < 400000; i++) { uint64_t b = r(); double v; memcpy(&v, &b, 8); checkDigits(std::fabs(v)); }
  double specials[] = {5e-324, 2.2250738585072014e-308, 2.2250738585072009e-308, 1.7976931348623157e308, 0.1, 0.5, 1, 21.5, 12345665.0, 1e23, 9007199254740993.0, 123456789012345678901234567890.0};
  for (double v : specials) checkDigits(v);
  // decimal texts: random digits and exponents, and halfway cases from doubles
  const char* fixed[] = {"0", "-0", "1", "0.1", "1e23", "2.2250738585072011e-308", "4.9406564584124654e-324", "2.4703282292062327e-324", "2.4703282292062328e-324", "1.7976931348623157e308", "1.7976931348623158e308", "1.7976931348623159e308", "1e309", "1e-400", "123.", ".5", "00012.5000e+02", "9007199254740993", "9007199254740992.9999999999999999999999999999999999999999999999999999999999999999", "0.", "1e", "1e+", "+.e3"};
  for (const char* t : fixed) checkParse(t);
  char t[1200];
  for (int i = 0; i < 60000; i++) {
    int k = 0; if (r() & 1) t[k++] = '-';
    int nd = 1 + r() % (i % 10 == 0 ? 900 : 25), dot = r() % (nd + 1);
    for (int j = 0; j < nd; j++) { if (j == dot && r() % 2) t[k++] = '.'; t[k++] = '0' + r() % 10; }
    if (r() % 2) { k += sprintf(t + k, "e%d", (int)(r() % 700) - 350); }
    t[k] = 0; checkParse(t);
  }
  for (int i = 0; i < 60000; i++) {  // halfway between two doubles, exactly, and next to it
    uint64_t b = r() & 0x7FEFFFFFFFFFFFFFull; double v; memcpy(&v, &b, 8); double w = std::nextafter(v, INFINITY);
    long double mid = ((long double)v + (long double)w) / 2;  // exact in x87 80-bit for most
    snprintf(t, sizeof t, "%.800Lg", mid); checkParse(t);
  }
  return bad;
}

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <random>
static long nzChecks(long& n) {
  std::mt19937_64 r(3); long bad = 0;
  const char* parts[] = {" ", "\t", "+", "-", "0x", "0X", "0", "1", "8", "f", "A", ".", "p", "P", "-", "+", "e", "1074", "1075", "1076", "1073", "inf", "INFINITY", "nan", "NaN", "x", "00000000000000000000000000000", "0.0000000000000000000000001", "1e-330", "1e-320", "2", "4"};
  const int np = sizeof parts / sizeof *parts;
  char t[400];
  for (int i = 0; i < 400000; i++) {
    int k = 0, m = 1 + r() % 8; t[0] = 0;
    for (int j = 0; j < m; j++) { strcat(t, parts[r() % np]); }
    bool a = strtod(t, nullptr) != 0.0, b = plc::str::nonzero(t); n++;
    if (a != b && bad++ < 20) printf("[%s] strtod %d mine %d (%a)\n", t, a, b, strtod(t, nullptr));
  }
  const char* fixed[] = {"0x1p-1074", "0x1p-1075", "0x1.0000001p-1075", "0x0.8p-1074", "0x.8p-1074", "0x3p-1076", "0x2p-1076", "0x1p-1076", "0x10p-1079", "0x18p-1080"};
  for (auto f : fixed) { bool a = strtod(f, nullptr) != 0.0, b = plc::str::nonzero(f); n++; if (a != b) { bad++; printf("[%s] strtod %d mine %d\n", f, a, b); } }
  return bad;
}

int main() {
  long n = 0;
  const long bad = numChecks(n, 1) + numChecks(n, 7) + nzChecks(n);
  printf("%ld checks, %ld differ\n", n, bad);
  return bad != 0;
}
