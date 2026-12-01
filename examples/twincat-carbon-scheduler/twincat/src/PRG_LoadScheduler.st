// Example wiring: a chiller pre-cooling a thermal store before the building opens. Link
// bJobRequest to the BMS "pre-cool requested" signal and bChillerEnable to the chiller's
// enable contact in the I/O tree. Write the API key to sApiKey at commissioning (it is
// persistent); never keep it in the project file you hand over.
PROGRAM PRG_LoadScheduler
VAR
    bJobRequest    AT %I* : BOOL;
    bJobAbort      AT %I* : BOOL;
    bChillerEnable AT %Q* : BOOL;
    fbFeed         : FB_WearebaseFeed;
    fbScheduler    : FB_LoadScheduler;
    aForecast      : ARRAY[0..GVL_Wearebase.MAX_SLOTS - 1] OF ST_CarbonSlot;
    nNowUnix       : LINT;
END_VAR
VAR PERSISTENT
    sApiKey : STRING(80);
END_VAR
// @implementation
nNowUnix := F_FiletimeToUnix(F_GetSystemTime());

// The feed first, with the scheduler's execute from the last cycle.
fbFeed(
    bExecute      := fbScheduler.bFeedExecute,
    aSlots        := aForecast,
    sHost         := 'api.example.com',
    nPort         := 443,
    sCaFile       := 'C:\TwinCAT\3.1\Config\Certificates\ca-bundle.pem',
    sApiKey       := sApiKey,
    sRegion       := 'london',
    nHorizonSlots := 48,
    nNowUnix      := nNowUnix);

fbScheduler(
    aFeedSlots         := aForecast,
    bRequest           := bJobRequest,
    bAbort             := bJobAbort,
    nNowUnix           := nNowUnix,
    nRunSlots          := 4,      // 2 h of chiller running
    nDeadlineSlots     := 24,     // finished within 12 h
    fPriceCapGbpMwh    := 0,      // set e.g. 250 to avoid starting into a price spike
    bFeedDone          := fbFeed.bDone,
    bFeedError         := fbFeed.bError,
    sFeedError         := fbFeed.sError,
    nFeedSlots         := fbFeed.nSlots,
    nFeedSlotStartUnix := fbFeed.nSlotStartUnix,
    bFeedPriceValid    := fbFeed.bPriceValid,
    fFeedPriceGbpMwh   := fbFeed.fPriceGbpMwh,
    nFeedChargedCalls  := fbFeed.nChargedCalls);
bChillerEnable := fbScheduler.bLoadEnable;
