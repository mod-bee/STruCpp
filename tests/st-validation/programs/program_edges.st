(* Edge inputs of a PROGRAM, BOOL R_EDGE and BOOL F_EDGE (IEC 61131-3
   Table 47, 6a 6b): the standard's AND_EDGE as a program. Each input is the
   Q of an implicit R_TRIG / F_TRIG, which start as those blocks do. *)
PROGRAM AND_EDGE
  VAR_INPUT
    X : BOOL R_EDGE;
    Y : BOOL F_EDGE;
  END_VAR
  VAR_OUTPUT
    Z : BOOL;
    rises : INT;
    falls : INT;
  END_VAR
  Z := X AND Y;
  IF X THEN rises := rises + 1; END_IF;
  IF Y THEN falls := falls + 1; END_IF;
END_PROGRAM
