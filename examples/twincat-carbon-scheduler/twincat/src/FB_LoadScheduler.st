// The job state machine. Call once per PLC cycle, after the feed (see PRG_LoadScheduler):
//   fbFeed(bExecute := fbScheduler.bFeedExecute, aSlots := aForecast, ...);
//   fbScheduler(bFeedDone := fbFeed.bDone, ..., aFeedSlots := aForecast);
// It does not own the feed, so PRG_SelfTest can drive it with scripted feeds.
//
//   IDLE --bRequest rising--> FETCH --done/error--> WAIT --planned start or latest start--> RUN --run time over--> IDLE
//                               ^                     |
//                               +----replan / retry---+
//
// The job always finishes by its deadline: FETCH and WAIT both start the load at the latest
// possible start whatever the feed is doing, so a feed outage, a hung request, a bad key or an
// empty credit balance costs carbon, never the job. A failed refresh that was billed anyway waits
// a full replan interval, so a broken response can never bill once a minute. bAbort returns to
// IDLE with the load off from any state. The run ends at the wall-clock end or after the run
// time on a monotonic timer, whichever comes first, so stepping the clock back cannot extend it.
// Mirrors LoadScheduler in ../../src/scheduler.ts.
FUNCTION_BLOCK FB_LoadScheduler
VAR_IN_OUT
    aFeedSlots : ARRAY[0..GVL_Wearebase.MAX_SLOTS - 1] OF ST_CarbonSlot; // FB_WearebaseFeed's forecast
END_VAR
VAR_INPUT
    bRequest           : BOOL;          // rising edge: a new job (e.g. "pre-cool the thermal store")
    bAbort             : BOOL;
    nNowUnix           : LINT;          // UTC seconds: F_FiletimeToUnix(F_GetSystemTime())
    nRunSlots          : INT := 4;      // half-hours the load runs (4 = 2 h)
    nDeadlineSlots     : INT := 24;     // must finish within 12 h of the request
    fPriceCapGbpMwh    : LREAL := 0;    // 0 = off
    nReplanSeconds     : LINT := 7200;  // refresh the plan every 2 h while waiting
    nRetrySeconds      : LINT := 60;    // retry an unbilled failed refresh after 1 min
    // what FB_WearebaseFeed reports this cycle
    bFeedDone          : BOOL;
    bFeedError         : BOOL;
    sFeedError         : STRING(255);
    nFeedSlots         : INT;
    nFeedSlotStartUnix : LINT;
    bFeedPriceValid    : BOOL;
    fFeedPriceGbpMwh   : LREAL;
    nFeedChargedCalls  : UDINT;
END_VAR
VAR_OUTPUT
    bLoadEnable       : BOOL;
    bFeedExecute      : BOOL;           // to FB_WearebaseFeed.bExecute on the next cycle
    eState            : E_SchedState;
    eStartReason      : E_PlanReason;   // why the load started (MUST_RUN when the latest start forced it)
    nPlannedStartUnix : LINT;
    nDeadlineUnix     : LINT;
    nRunEndUnix       : LINT;
    bHavePlan         : BOOL;
    sLastError        : STRING(255);
    nChargedCalls     : UDINT;          // billed calls since start-up
    nRefreshes        : UDINT;          // refreshes that ended, done or error
END_VAR
VAR
    fbPlan       : FB_PlanWindow;
    tonRun       : TON;
    bLastRequest : BOOL;
    bRising      : BOOL;
    bStart       : BOOL;
    nNextFetch   : LINT;
    nLatestStart : LINT;
END_VAR
// @implementation
bRising := bRequest AND NOT bLastRequest;
bLastRequest := bRequest;

IF bAbort THEN
    eState := E_SchedState.IDLE;
    bLoadEnable := FALSE;
    bFeedExecute := FALSE;
    tonRun(IN := FALSE);
    RETURN;
END_IF

nLatestStart := nDeadlineUnix - INT_TO_LINT(nRunSlots) * GVL_Wearebase.SLOT_SECONDS;
bStart := FALSE;
CASE eState OF
E_SchedState.IDLE:
    bLoadEnable := FALSE;
    IF bRising THEN
        nDeadlineUnix := nNowUnix + INT_TO_LINT(nDeadlineSlots) * GVL_Wearebase.SLOT_SECONDS;
        bHavePlan := FALSE;
        sLastError := '';
        // No slack at all: start now and buy no data, since no forecast could change the answer.
        IF nNowUnix >= nDeadlineUnix - INT_TO_LINT(nRunSlots) * GVL_Wearebase.SLOT_SECONDS THEN
            eStartReason := E_PlanReason.MUST_RUN;
            bStart := TRUE;
        ELSE
            bFeedExecute := TRUE;
            eState := E_SchedState.FETCH;
        END_IF
    END_IF

E_SchedState.FETCH:
    // A refresh that ended this cycle is booked first, whatever happens next.
    IF bFeedDone OR bFeedError THEN
        nChargedCalls := nChargedCalls + nFeedChargedCalls;
        nRefreshes := nRefreshes + 1;
    END_IF
    // The deadline outranks a refresh in flight: a slow or hung request must not delay the start.
    IF nNowUnix >= nLatestStart THEN
        bFeedExecute := FALSE;
        eStartReason := E_PlanReason.MUST_RUN;
        bStart := TRUE;
    ELSIF bFeedDone THEN
        fbPlan(aSlots := aFeedSlots,
               nCount := nFeedSlots,
               nRunSlots := nRunSlots,
               nDeadlineSlots := LINT_TO_INT((nDeadlineUnix - nFeedSlotStartUnix) / GVL_Wearebase.SLOT_SECONDS),
               bPriceValid := bFeedPriceValid,
               fPriceGbpMwh := fFeedPriceGbpMwh,
               fPriceCapGbpMwh := fPriceCapGbpMwh);
        nPlannedStartUnix := nFeedSlotStartUnix + INT_TO_LINT(fbPlan.nStart) * GVL_Wearebase.SLOT_SECONDS;
        bHavePlan := TRUE;
        sLastError := '';
        nNextFetch := nNowUnix + nReplanSeconds;
        bFeedExecute := FALSE;
        eState := E_SchedState.WAIT;
    ELSIF bFeedError THEN
        sLastError := sFeedError;
        IF nFeedChargedCalls > 0 THEN
            nNextFetch := nNowUnix + nReplanSeconds;
        ELSE
            nNextFetch := nNowUnix + nRetrySeconds;
        END_IF
        bFeedExecute := FALSE;
        eState := E_SchedState.WAIT;
    END_IF

E_SchedState.WAIT:
    IF nNowUnix >= nLatestStart THEN
        eStartReason := E_PlanReason.MUST_RUN;
        bStart := TRUE;
    ELSIF bHavePlan AND nNowUnix >= nPlannedStartUnix THEN
        eStartReason := fbPlan.eReason;
        bStart := TRUE;
    ELSIF nNowUnix >= nNextFetch THEN
        bFeedExecute := TRUE;
        eState := E_SchedState.FETCH;
    END_IF

E_SchedState.RUN:
    bLoadEnable := TRUE;
    IF nNowUnix >= nRunEndUnix OR tonRun.Q THEN
        bLoadEnable := FALSE;
        eState := E_SchedState.IDLE;
    END_IF
END_CASE

IF bStart THEN
    nRunEndUnix := nNowUnix + INT_TO_LINT(nRunSlots) * GVL_Wearebase.SLOT_SECONDS;
    bLoadEnable := TRUE;
    eState := E_SchedState.RUN;
END_IF
tonRun(IN := eState = E_SchedState.RUN, PT := UDINT_TO_TIME(INT_TO_UDINT(MAX(1, nRunSlots)) * 1800000));
