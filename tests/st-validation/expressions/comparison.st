PROGRAM ComparisonTest
  VAR
    eq_true : BOOL;
    eq_false : BOOL;
    neq_true : BOOL;
    lt_true : BOOL;
    lt_false : BOOL;
    gt_true : BOOL;
    le_eq : BOOL;
    le_lt : BOOL;
    ge_eq : BOOL;
    ge_gt : BOOL;
    chain_bool : BOOL;
    chain_left : BOOL;
    chain_eq : BOOL;
    a : INT := 1;
    b : INT := 2;
    t : BOOL := TRUE;
  END_VAR

  eq_true := 5 = 5;
  eq_false := 5 = 6;
  neq_true := 5 <> 6;
  lt_true := 3 < 5;
  lt_false := 5 < 3;
  gt_true := 5 > 3;
  le_eq := 5 <= 5;
  le_lt := 3 <= 5;
  ge_eq := 5 >= 5;
  ge_gt := 5 >= 3;
  chain_bool := b > a > 0;
  chain_left := b = a = FALSE;
  chain_eq := t = a < b;
END_PROGRAM
