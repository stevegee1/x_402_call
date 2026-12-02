# TwinCAT carbon-aware load scheduler

A Beckhoff TwinCAT 3 PLC library that moves a flexible load (chiller pre-cooling a thermal store, EV charging, air compressors, batch heating) to the cleanest half-hours on the GB grid. It reads the wearebase trading feed over HTTPS, paid from a GBP credits account.

You give the controller a job: run for N half-hours, finish within M. It fetches the NESO regional carbon intensity forecast for its region, plus the latest Elexon imbalance price. It starts the load in the window with the lowest average forecast, replans as the forecast is revised, and always finishes by the deadline, even if the feed is down.

```
Region london, forecast from 2026-12-01T21:00:00Z (48 half-hours)      (real NESO forecast, recorded 2026-12-01)

21:00  .   172 #############################
 ...
03:30 RUN  142 ########################
04:00 RUN  143 ########################
04:30 RUN  143 ########################
05:00 RUN  142 ########################
 ...
08:30  .   181 ##############################   <- deadline

Decision: start at 03:30 UTC for 2 h  (lowest average carbon window before the deadline)
Window average 142.5 gCO2/kWh vs 165.8 if started now: 14.0% less carbon
```

## What is verified, and what is not

| Part | Status |
|---|---|
| Scheduling logic (`FB_PlanWindow`, `F_WindowAvg`, `F_BestWindow`) | Its TypeScript twin (`src/plan.ts`) passes the 15 shared vectors plus a 3,000-case property test. The same vectors are generated into `PRG_SelfTest`, which runs them **on the PLC**. |
| Time and ISO parsing (`F_FiletimeToUnix`, `F_UnixToIso`, `F_IsoToUnix`) | The twin (`src/time.ts`) matches JavaScript `Date` on 5,000 sampled instants from 1970 to 9999 and passes 24 shared vectors, which `PRG_SelfTest` also runs. |
| Job state machine (`FB_LoadScheduler`) | 8 hand-computed job timelines (`test/schedule-vectors.json`) run against the twin (`src/scheduler.ts`), and `PRG_SelfTest` runs them **on the PLC** with a scripted feed. They cover a planned start, a revised forecast, the feed refused all night, a billed failure, recovery, no slack, a hung request, and abort. A further test checks that in every timeline the load runs once, for exactly the run time, and is off by the deadline. |
| HTTP client (`FB_WearebaseFeed`) | **The PLC block is not executed by any test** (it needs the Beckhoff libraries and a network). Its twin (`src/feed.ts`) runs against the **real gateway trading product** with a credits key in `apps/gateway/test/products/trading/twincat-feed.e2e.test.ts`: response shape, billing (GBP 0.052 per refresh), 402 with no credits, 503 on stale data, and no charge on refusals. Unit tests cover timeouts, a 200 body that isn't JSON, and a bad price body. |
| Structured Text compiles in TwinCAT | **Not verified.** This was built on macOS without TwinCAT. The sources are checked for balanced blocks, defined names, constants and enum codes that match the twin, and generated files that are current. The first build in TwinCAT XAE is the real check. |

The risk is concentrated in one function block. `FB_WearebaseFeed` is the only object that uses Beckhoff libraries (`test/tcpou.test.ts` enforces this). If anything fails to compile, look there first, at these calls:

| Call | Library |
|---|---|
| `FB_IotHttpClient` (`sHostName`, `nHostPort`, `bKeepAlive`, `tConnectionTimeout`, `stTLS.sCA`, `bConfigured`, `Execute()`) | Tc3_IotBase |
| `FB_IotHttpRequest.SendRequest(sUri, fbClient, eRequestType, pContent, nContentSize, fbHeader)`, `bBusy`, `bError`, `eErrorId` (printed with `TO_STRING`), `nStatusCode`, `GetJsonDomContent()` | Tc3_IotBase |
| `FB_IotHttpHeaderFieldMap.AddField(field, value, bAppendValue)`, called on every refresh with `bAppendValue := FALSE` so a rotated key takes effect at once. Check that `FALSE` replaces the value in your library version. | Tc3_IotBase |
| `FB_JsonDomParser.FindMember`, `GetArraySize`, `GetArrayValueByIdx`, `GetString`, `GetDouble`, `IsNumber` | Tc3_JsonXml |
| `F_GetSystemTime()` (UTC FILETIME) | Tc2_System |

## Requirements

- TwinCAT 3.1 build 4024 or later, on an IPC with internet access (outbound HTTPS to the gateway).
- A TF6760 TwinCAT 3 IoT HTTPS/REST licence, and the library references Tc3_IotBase, Tc3_JsonXml and Tc2_System.
- A wearebase credits account and API key (`mk_live_…`). Top it up in GBP. Card or bank transfer, no wallet.
- The IPC clock synced by NTP. Every time calculation runs on UTC from `F_GetSystemTime()`.

## Install

1. Add the three library references to the PLC project.
2. Right-click the PLC project, choose **Add > Existing Item**, and add every file in `twincat/PLC/`.
3. Go online, set `PRG_SelfTest.bRun := TRUE` once, and check that `nPassed = nExpected` (53) and `nFailed = 0`. It finishes after 9 cycles: the pure checks first, then one job timeline per cycle. If anything fails, `sFirstFailure` names the case. Don't use the library until the self-test passes.
4. Add `PRG_LoadScheduler` to a task. A 10 to 100 ms cycle is fine, because the logic runs on wall-clock seconds, not cycles. Link `bJobRequest`, `bJobAbort` and `bChillerEnable` in the I/O tree.
5. Set `sHost` to the gateway host and `sCaFile` to a PEM CA bundle on the IPC. The host and port are applied on first use. Changing them later needs a runtime restart, and until then the feed reports exactly that error. An empty `sCaFile` means plain HTTP, which is only for a gateway on the local network. Write the API key to the persistent `sApiKey` at commissioning. Don't save it in the project you hand over.
6. Pick the region the site is in:

   `north_scotland`, `south_scotland`, `north_west_england`, `north_east_england`, `yorkshire`, `north_wales_merseyside`, `south_wales`, `west_midlands`, `east_midlands`, `east_england`, `south_west_england`, `south_england`, `london`, `south_east_england`.

## How it decides

`FB_PlanWindow` takes the first rule that applies:

| Reason | When | Start |
|---|---|---|
| `MUST_RUN` | The deadline leaves no slack | Now |
| `NEGATIVE_PRICE` | The latest system sell price is below zero (the grid pays you to consume) | Now |
| `NO_DATA_FAILSAFE` | No window inside the deadline has a valid forecast for every half-hour | Now, so the job still completes |
| `PRICE_CAP_DEFER` | The best window is now, the latest price is at or above `fPriceCapGbpMwh`, and a later window exists | Best later window |
| `CARBON_WINDOW` | Otherwise | Lowest average forecast window. Ties go to the earliest. |

Prices act only on "now". Elexon publishes settled prices, not forecasts, so the feed has no future prices to plan against. The price is ignored when it is more than an hour old.

`FB_LoadScheduler` measures the deadline from the moment of the request. If the deadline leaves no slack, it starts at once and buys no data. Otherwise it refreshes the plan every `nReplanSeconds` (default 2 h) while it waits. A failed refresh that wasn't billed is retried after `nRetrySeconds` (default 60 s). A failed refresh that was billed (a 200 whose body could not be read) waits the full `nReplanSeconds`, so a broken response can never bill once a minute. At the latest possible start the load switches on regardless of the feed, even with a request still in flight. Once started, the load runs for the full `nRunSlots` without interruption. The run ends at the wall-clock end or after the run time on a monotonic timer, whichever comes first, so an NTP step back cannot stretch it. `bAbort` stops it from any state.

## What can go wrong, and what happens

| Failure | Charged? | Effect on the job |
|---|---|---|
| Key rejected (401), out of credits (402) | No | `sLastError` says which. Retries every 2 minutes (the 60 s retry, then one cycle to re-arm). Starts at the latest start if it never recovers. |
| Forecast stale at the source (503), nothing recorded (404) | No | Same as above |
| Network down, DNS failure | No | Same as above |
| Timeout (20 s per request, sending and waiting) | Possibly: the gateway bills when it answers 200, even if the PLC has already given up | Same as above |
| 200 with a body that cannot be read (not JSON, too large for the client) | Yes, the carbon call | `sLastError` = "carbon response is not JSON". Waits a full replan interval before trying again. |
| Price call fails | Only the carbon call | Plans on carbon alone |
| Gaps in the forecast | Billed as normal | Windows that cross a gap are skipped |
| IPC clock wrong | – | The wrong half-hours are requested. Keep NTP on. |

## Cost

One refresh costs two calls: carbon history at GBP 0.042 and the latest price at GBP 0.010, so GBP 0.052 in total, net of VAT. The number of refreshes depends on `nReplanSeconds`:

| Setting | Refreshes per job (12 h deadline, start late in the window) | Per job | One job a day, per year |
|---|---|---|---|
| `nReplanSeconds := 86400` (plan once) | 1 | GBP 0.05 | about GBP 19 |
| default, every 2 h | up to 5 (at 0, 2, 4, 6 and 8 h; the latest start is at 10 h) | up to GBP 0.26 | up to about GBP 95 |

`FB_LoadScheduler.nChargedCalls` counts every billed call the PLC saw answered, including those in failed refreshes, so the site can reconcile against the account's usage page.

## Run the demo on a laptop

The same logic runs as TypeScript. It needs no TwinCAT.

```bash
pnpm install
# offline, on tonight's recorded London forecast (no network, no charge), with the PLC state machine stepped minute by minute
pnpm --filter @mx/twincat-demo demo --fixture fixtures/london-2026-12-01T21.json --now 2026-12-01T21:10:00Z --simulate
# live, against a gateway (two billed calls, GBP 0.052)
WEAREBASE_API_KEY=mk_test_... pnpm --filter @mx/twincat-demo demo --gateway https://<gateway-host> --region london
```

Options: `--run-slots 4` `--deadline-slots 24` `--price-cap 250` `--horizon 48` `--price -5` (offline only: pretend the latest SSP).

## Live demo on the gateway

The gateway can host this demo at `/demo/twincat`: pick a region, run time, deadline and price cap; the page shows the chosen window on the forecast, the controller's state machine stepped minute by minute, and the two billed calls with the house account's balance after each. It imports `src/plan.ts`, `src/scheduler.ts` and `src/feed.ts` from this package (no copy), and buys through the gateway's own credits pipeline in process, so each refresh is a real, metered sale.

It is off unless the gateway has a house credits key:

| Variable | Default | Meaning |
| --- | --- | --- |
| `DEMO_CREDITS_KEY` | unset (off, both paths 404) | `mk_test_…` / `mk_live_…` key of a topped-up house account. Needs `TRADING_ENABLED=true`. |
| `DEMO_CACHE_SECONDS` | 600 | Reuse a bought forecast per region this long, never across a half-hour boundary. Changing the job replans on it for free. |
| `DEMO_DAILY_BUDGET_GBP` | 2 | Most the demo spends per UTC day, per replica. Past it, visitors see the last bought data, or a "budget spent" message. |

Worst case per replica per day is the budget plus one refresh (GBP 0.052): refreshes in flight are reserved against the budget, so a burst across all 14 regions can't overshoot it. Concurrent visitors share one purchase, a region whose refresh was refused is not tried again for 60 s, each in-process call times out after 20 s like the PLC's, and `/demo/twincat/plan` is limited to 60 requests a minute per client IP. The spend is counted in memory, so a restart or a new replica starts a fresh budget; the house account's balance is the hard cap, so top it up with only what you are willing to spend. Purchases log as `twincat demo bought a refresh` and count in `demo_twincat_purchases_total`.

## Developing

`twincat/src/*.st` is the source of truth. `twincat/PLC/` is generated: never edit it by hand.

```bash
pnpm --filter @mx/twincat-demo build:twincat           # regenerate twincat/PLC (and PRG_SelfTest from test/vectors.json and test/schedule-vectors.json)
pnpm --filter @mx/twincat-demo build:twincat --check   # fail if stale
pnpm --filter @mx/twincat-demo test                    # twin, vectors, generator and source checks
pnpm --filter @mx/gateway exec vitest run test/products/trading/twincat-feed.e2e.test.ts   # contract with the gateway
```

If you change the logic, change the `.st` file and its twin in `src/` together, and add a case to `test/vectors.json` (plan, time) or `test/schedule-vectors.json` (job timelines). It then runs on both sides.

## Licences

The forecast is NESO data, "Supported by National Energy SO Open Data". Prices are Elexon BMRS data, "Contains BMRS data © Elexon Limited copyright and database right 2026". Both lines come back in every response under `source`. Not for safety-critical control: a chiller's own protections must not depend on this schedule.
