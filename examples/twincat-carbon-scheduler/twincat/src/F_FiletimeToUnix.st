// UTC Unix seconds from F_GetSystemTime() (100 ns ticks since 1601-01-01 UTC). -1 before 1970.
FUNCTION F_FiletimeToUnix : LINT
VAR_INPUT
    nFiletime : ULINT;
END_VAR
// @implementation
IF nFiletime < GVL_Wearebase.FILETIME_UNIX_EPOCH THEN
    F_FiletimeToUnix := -1;
ELSE
    F_FiletimeToUnix := ULINT_TO_LINT((nFiletime - GVL_Wearebase.FILETIME_UNIX_EPOCH) / 10000000);
END_IF
