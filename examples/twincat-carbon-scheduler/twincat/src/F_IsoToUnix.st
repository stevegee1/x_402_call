// Unix seconds from the gateway's "YYYY-MM-DDTHH:MM:SS[.fff]Z" (UTC only). -1 for anything else.
FUNCTION F_IsoToUnix : LINT
VAR_INPUT
    sIso : STRING(40);
END_VAR
VAR
    nLen  : INT;
    k     : INT;
    nY    : LINT;
    nMo   : LINT;
    nD    : LINT;
    nH    : LINT;
    nMi   : LINT;
    nSe   : LINT;
    bLeap : BOOL;
    aDim  : ARRAY[1..12] OF LINT := [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
END_VAR
// @implementation
F_IsoToUnix := -1;
nLen := LEN(sIso);
IF nLen < 20 THEN
    RETURN;
END_IF
// '-' 16#2D, 'T' 16#54, ':' 16#3A, '.' 16#2E, 'Z' 16#5A
IF sIso[4] <> 16#2D OR sIso[7] <> 16#2D OR sIso[10] <> 16#54 OR sIso[13] <> 16#3A OR sIso[16] <> 16#3A THEN
    RETURN;
END_IF
IF sIso[19] = 16#2E THEN
    k := 20;
    WHILE k < nLen AND_THEN (sIso[k] >= 48 AND sIso[k] <= 57) DO
        k := k + 1;
    END_WHILE
    IF k = 20 OR k <> nLen - 1 THEN
        RETURN;
    END_IF
    IF sIso[k] <> 16#5A THEN
        RETURN;
    END_IF
ELSIF sIso[19] <> 16#5A OR nLen <> 20 THEN
    RETURN;
END_IF
nY := F_Digits(sIso, 0, 4);
nMo := F_Digits(sIso, 5, 2);
nD := F_Digits(sIso, 8, 2);
nH := F_Digits(sIso, 11, 2);
nMi := F_Digits(sIso, 14, 2);
nSe := F_Digits(sIso, 17, 2);
IF nY < 1970 OR nMo < 1 OR nMo > 12 OR nD < 1 OR nH < 0 OR nH > 23 OR nMi < 0 OR nMi > 59 OR nSe < 0 OR nSe > 59 THEN
    RETURN;
END_IF
bLeap := (nY MOD 4 = 0 AND nY MOD 100 <> 0) OR nY MOD 400 = 0;
IF nD > aDim[nMo] OR (nMo = 2 AND nD = 29 AND NOT bLeap) THEN
    RETURN;
END_IF
F_IsoToUnix := F_DaysFromCivil(nY, nMo, nD) * 86400 + nH * 3600 + nMi * 60 + nSe;
