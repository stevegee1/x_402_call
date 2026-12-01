// Start of the 30-minute period containing nUnix (nUnix >= 0).
FUNCTION F_SlotStart : LINT
VAR_INPUT
    nUnix : LINT;
END_VAR
// @implementation
F_SlotStart := nUnix - (nUnix MOD GVL_Wearebase.SLOT_SECONDS);
