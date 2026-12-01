// Zero-padded decimal (nValue >= 0).
FUNCTION F_Pad : STRING(20)
VAR_INPUT
    nValue : LINT;
    nWidth : INT;
END_VAR
VAR
    s : STRING(20);
END_VAR
// @implementation
s := LINT_TO_STRING(nValue);
WHILE LEN(s) < nWidth DO
    s := CONCAT('0', s);
END_WHILE
F_Pad := s;
