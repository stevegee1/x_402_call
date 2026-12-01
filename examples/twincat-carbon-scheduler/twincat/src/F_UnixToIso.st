// "YYYY-MM-DDTHH:MM:SSZ" for Unix seconds >= 0 (H. Hinnant's civil_from_days).
FUNCTION F_UnixToIso : STRING(20)
VAR_INPUT
    nUnix : LINT;
END_VAR
VAR
    nDays : LINT;
    nSecs : LINT;
    nZ    : LINT;
    nEra  : LINT;
    nDoe  : LINT;
    nYoe  : LINT;
    nDoy  : LINT;
    nMp   : LINT;
    nD    : LINT;
    nM    : LINT;
    nY    : LINT;
    s     : STRING(20);
END_VAR
// @implementation
nDays := nUnix / 86400;
nSecs := nUnix - nDays * 86400;
nZ := nDays + 719468;
nEra := nZ / 146097;
nDoe := nZ - nEra * 146097;
nYoe := (nDoe - nDoe / 1460 + nDoe / 36524 - nDoe / 146096) / 365;
nDoy := nDoe - (365 * nYoe + nYoe / 4 - nYoe / 100);
nMp := (5 * nDoy + 2) / 153;
nD := nDoy - (153 * nMp + 2) / 5 + 1;
IF nMp < 10 THEN
    nM := nMp + 3;
ELSE
    nM := nMp - 9;
END_IF
nY := nYoe + nEra * 400;
IF nM <= 2 THEN
    nY := nY + 1;
END_IF
s := CONCAT(F_Pad(nY, 4), '-');
s := CONCAT(s, F_Pad(nM, 2));
s := CONCAT(s, '-');
s := CONCAT(s, F_Pad(nD, 2));
s := CONCAT(s, 'T');
s := CONCAT(s, F_Pad(nSecs / 3600, 2));
s := CONCAT(s, ':');
s := CONCAT(s, F_Pad((nSecs MOD 3600) / 60, 2));
s := CONCAT(s, ':');
s := CONCAT(s, F_Pad(nSecs MOD 60, 2));
F_UnixToIso := CONCAT(s, 'Z');
