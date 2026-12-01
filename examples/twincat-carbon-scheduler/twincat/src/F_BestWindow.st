// Lowest-average complete window starting in [nFirst, nLast]. Strict < keeps the earliest on a tie.
FUNCTION F_BestWindow : BOOL
VAR_IN_OUT
    aSlots : ARRAY[0..GVL_Wearebase.MAX_SLOTS - 1] OF ST_CarbonSlot;
END_VAR
VAR_INPUT
    nCount : INT;
    nFirst : INT;
    nLast  : INT;
    nLen   : INT;
END_VAR
VAR_OUTPUT
    nStart : INT;
    fAvg   : LREAL;
END_VAR
VAR
    s      : INT;
    fThis  : LREAL;
    bFound : BOOL;
END_VAR
// @implementation
bFound := FALSE;
nStart := 0;
fAvg := 0;
FOR s := nFirst TO nLast DO
    IF F_WindowAvg(aSlots := aSlots, nCount := nCount, nStart := s, nLen := nLen, fAvg => fThis) THEN
        IF NOT bFound OR fThis < fAvg THEN
            bFound := TRUE;
            nStart := s;
            fAvg := fThis;
        END_IF
    END_IF
END_FOR
F_BestWindow := bFound;
