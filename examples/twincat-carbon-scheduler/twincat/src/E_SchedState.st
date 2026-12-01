// FB_LoadScheduler states. Codes match STATE_CODE in ../../src/scheduler.ts.
{attribute 'qualified_only'}
{attribute 'strict'}
TYPE E_SchedState :
(
    IDLE  := 0,
    FETCH := 10,
    WAIT  := 20,
    RUN   := 30
) INT;
END_TYPE
