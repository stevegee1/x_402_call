// Decimal value of sIn[nPos .. nPos + nCount - 1] (0-based bytes); -1 if any byte is not a digit.
FUNCTION F_Digits : LINT
VAR_INPUT
    sIn    : STRING(40);
    nPos   : INT;
    nCount : INT;
END_VAR
VAR
    k : INT;
    v : LINT;
END_VAR
// @implementation
v := 0;
FOR k := nPos TO nPos + nCount - 1 DO
    IF sIn[k] < 48 OR sIn[k] > 57 THEN
        F_Digits := -1;
        RETURN;
    END_IF
    v := v * 10 + BYTE_TO_LINT(sIn[k]) - 48;
END_FOR
F_Digits := v;
