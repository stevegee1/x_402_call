// One half-hour of the regional carbon intensity forecast.
TYPE ST_CarbonSlot :
STRUCT
    fGco2  : LREAL; // forecast gCO2/kWh
    bValid : BOOL;  // FALSE: the feed had no "ok" value for this half-hour
END_STRUCT
END_TYPE
