TEST 'a program reads its R_EDGE and F_EDGE inputs as their edges'
  VAR uut : AND_EDGE; END_VAR
  uut(X := FALSE, Y := FALSE);
  ASSERT_FALSE(uut.Z);
  ASSERT_EQ(uut.falls, 0);
  uut(X := FALSE, Y := TRUE);
  ASSERT_FALSE(uut.Z);
  uut(X := TRUE, Y := FALSE);
  ASSERT_TRUE(uut.Z);
  ASSERT_EQ(uut.rises, 1);
  ASSERT_EQ(uut.falls, 1);
  uut(X := TRUE, Y := FALSE);
  ASSERT_FALSE(uut.Z);
  ASSERT_EQ(uut.rises, 1);
  ASSERT_EQ(uut.falls, 1);
  ASSERT_TRUE(uut.X);
END_TEST
