// When should a load of nRunSlots half-hours start so it ends by the deadline at the lowest
// average grid carbon intensity? Synchronous: outputs are valid on return. Rules, in order:
// MUST_RUN, NEGATIVE_PRICE, NO_DATA_FAILSAFE, PRICE_CAP_DEFER, CARBON_WINDOW (see E_PlanReason).
// Mirrors planWindow() in ../../src/plan.ts; PRG_SelfTest runs the shared vectors.
FUNCTION_BLOCK FB_PlanWindow
VAR_IN_OUT
    aSlots : ARRAY[0..GVL_Wearebase.MAX_SLOTS - 1] OF ST_CarbonSlot; // slot 0 = the half-hour containing now
END_VAR
VAR_INPUT
    nCount          : INT;   // slots filled in aSlots
    nRunSlots       : INT;   // half-hours the load runs, back to back
    nDeadlineSlots  : INT;   // must finish within this many half-hours from the start of slot 0
    bPriceValid     : BOOL;
    fPriceGbpMwh    : LREAL; // latest system sell price
    fPriceCapGbpMwh : LREAL; // 0 = cap off
END_VAR
VAR_OUTPUT
    nStart       : INT;   // slot offset to start in; 0 = now
    fWindowAvg   : LREAL; // gCO2/kWh over the chosen window
    fRunNowAvg   : LREAL; // gCO2/kWh if started now (0 when not computable)
    bRunNowValid : BOOL;
    fSavingPct   : LREAL; // carbon saved against starting now, %
    bRunNow      : BOOL;
    eReason      : E_PlanReason;
END_VAR
VAR
    nN         : INT;
    nLen       : INT;
    nDeadline  : INT;
    nLastStart : INT;
    nBest      : INT;
    fBest      : LREAL;
    nLater     : INT;
    fLater     : LREAL;
END_VAR
// @implementation
nN := MAX(0, MIN(nCount, GVL_Wearebase.MAX_SLOTS));
nLen := MAX(1, MIN(nRunSlots, GVL_Wearebase.MAX_SLOTS));
nDeadline := MIN(nDeadlineSlots, GVL_Wearebase.MAX_SLOTS);
nLastStart := MIN(nDeadline - nLen, nN - nLen);
bRunNowValid := F_WindowAvg(aSlots := aSlots, nCount := nN, nStart := 0, nLen := nLen, fAvg => fRunNowAvg);

IF nDeadline - nLen <= 0 THEN
    nStart := 0;
    fWindowAvg := fRunNowAvg;
    eReason := E_PlanReason.MUST_RUN;
ELSIF bPriceValid AND fPriceGbpMwh < 0 THEN
    nStart := 0;
    fWindowAvg := fRunNowAvg;
    eReason := E_PlanReason.NEGATIVE_PRICE;
ELSIF NOT F_BestWindow(aSlots := aSlots, nCount := nN, nFirst := 0, nLast := nLastStart, nLen := nLen, nStart => nBest, fAvg => fBest) THEN
    nStart := 0;
    fWindowAvg := fRunNowAvg;
    eReason := E_PlanReason.NO_DATA_FAILSAFE;
ELSE
    nStart := nBest;
    fWindowAvg := fBest;
    eReason := E_PlanReason.CARBON_WINDOW;
    IF nBest = 0 AND fPriceCapGbpMwh > 0 AND bPriceValid AND fPriceGbpMwh >= fPriceCapGbpMwh THEN
        IF F_BestWindow(aSlots := aSlots, nCount := nN, nFirst := 1, nLast := nLastStart, nLen := nLen, nStart => nLater, fAvg => fLater) THEN
            nStart := nLater;
            fWindowAvg := fLater;
            eReason := E_PlanReason.PRICE_CAP_DEFER;
        END_IF
    END_IF
END_IF

IF bRunNowValid AND fRunNowAvg > 0 THEN
    fSavingPct := (fRunNowAvg - fWindowAvg) / fRunNowAvg * 100.0;
ELSE
    fSavingPct := 0;
END_IF
bRunNow := nStart = 0;
