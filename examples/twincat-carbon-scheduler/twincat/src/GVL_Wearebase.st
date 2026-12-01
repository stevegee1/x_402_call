// Constants shared by every object in this library. Mirrors MAX_SLOTS, SLOT_SECONDS,
// FILETIME_UNIX_EPOCH and PRICE_MAX_AGE_SECONDS in ../../src (checked by test/st-source.test.ts).
{attribute 'qualified_only'}
VAR_GLOBAL CONSTANT
    MAX_SLOTS             : INT  := 96;                  // 48 h of half-hours
    SLOT_SECONDS          : LINT := 1800;                // one trading-feed period
    FILETIME_UNIX_EPOCH   : ULINT := 116444736000000000; // F_GetSystemTime() at 1970-01-01T00:00:00Z
    PRICE_MAX_AGE_SECONDS : LINT := 3600;                // older imbalance prices are ignored
END_VAR
