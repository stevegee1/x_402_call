// Days since 1970-01-01 for a Gregorian date, year >= 1970 (H. Hinnant's days_from_civil).
FUNCTION F_DaysFromCivil : LINT
VAR_INPUT
    nYear  : LINT;
    nMonth : LINT;
    nDay   : LINT;
END_VAR
VAR
    nYy  : LINT;
    nMm  : LINT;
    nEra : LINT;
    nYoe : LINT;
    nDoy : LINT;
    nDoe : LINT;
END_VAR
// @implementation
IF nMonth <= 2 THEN
    nYy := nYear - 1;
    nMm := nMonth + 9;
ELSE
    nYy := nYear;
    nMm := nMonth - 3;
END_IF
nEra := nYy / 400;
nYoe := nYy - nEra * 400;
nDoy := (153 * nMm + 2) / 5 + nDay - 1;
nDoe := nYoe * 365 + nYoe / 4 - nYoe / 100 + nDoy;
F_DaysFromCivil := nEra * 146097 + nDoe - 719468;
