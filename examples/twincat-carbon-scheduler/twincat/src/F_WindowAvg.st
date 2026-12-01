// TRUE and the average gCO2/kWh if every slot in [nStart, nStart + nLen) is valid and below nCount.
FUNCTION F_WindowAvg : BOOL
VAR_IN_OUT
    aSlots : ARRAY[0..GVL_Wearebase.MAX_SLOTS - 1] OF ST_CarbonSlot;
END_VAR
VAR_INPUT
    nCount : INT;
    nStart : INT;
    nLen   : INT;
END_VAR
VAR_OUTPUT
    fAvg : LREAL;
END_VAR
VAR
    i    : INT;
    fSum : LREAL;
END_VAR
// @implementation
F_WindowAvg := FALSE;
fAvg := 0;
fSum := 0;
IF nStart < 0 OR nLen < 1 OR nStart + nLen > nCount OR nStart + nLen > GVL_Wearebase.MAX_SLOTS THEN
    RETURN;
END_IF
FOR i := nStart TO nStart + nLen - 1 DO
    IF NOT aSlots[i].bValid THEN
        RETURN;
    END_IF
    fSum := fSum + aSlots[i].fGco2;
END_FOR
fAvg := fSum / INT_TO_LREAL(nLen);
F_WindowAvg := TRUE;
