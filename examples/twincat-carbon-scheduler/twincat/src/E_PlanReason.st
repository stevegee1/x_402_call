// Why FB_PlanWindow chose its start. Codes match REASON_CODE in ../../src/plan.ts.
{attribute 'qualified_only'}
{attribute 'strict'}
TYPE E_PlanReason :
(
    NONE             := 0,
    CARBON_WINDOW    := 1, // lowest average forecast window inside the deadline
    MUST_RUN         := 2, // no slack left before the deadline
    NEGATIVE_PRICE   := 3, // latest imbalance price below zero: start now
    PRICE_CAP_DEFER  := 4, // best window was now, price at or above the cap, later window taken
    NO_DATA_FAILSAFE := 5  // no complete forecast window: start now so the job still completes
) INT;
END_TYPE
