/**
 * The job state machine the PLC runs every cycle. Mirrors FB_LoadScheduler in ../twincat/src.
 * The scheduler does not own the feed: each cycle the caller polls the feed with last cycle's
 * `feedExecute`, then passes what the feed reports into `step` (see `cycle`). That split is what
 * lets PRG_SelfTest drive the PLC block with scripted feeds from test/schedule-vectors.json.
 *
 *   IDLE --request--> FETCH --done/error--> WAIT --planned start or latest start--> RUN --run time over--> IDLE
 *                       ^                    |
 *                       +--replan / retry----+
 *
 * The job always finishes by its deadline: FETCH and WAIT both start the load at the latest
 * possible start whatever the feed is doing, so a feed outage, a hung request, an expired key or an
 * empty credit balance costs carbon, never the job. Abort returns to IDLE with the load off.
 *
 * A failed refresh that was billed anyway (a 200 whose body could not be read) waits a full
 * replan interval before trying again, so a broken response can never bill once a minute.
 */
import { planWindow, type Plan, REASON_CODE } from "./plan";
import { FeedError, type FeedResult } from "./feed";
import { SLOT_SECONDS } from "./time";

export type State = "idle" | "fetch" | "wait" | "run";
/** E_SchedState codes on the PLC. */
export const STATE_CODE: Record<State, number> = { idle: 0, fetch: 10, wait: 20, run: 30 };

/** What FB_WearebaseFeed exposes each cycle: an edge-triggered, cyclic function block. */
export interface FeedPoll {
  busy: boolean;
  done: boolean;
  error: boolean;
  message: string;
  result: FeedResult | null;
  /** Billed calls in the refresh that just ended, on done and on error alike. */
  chargedCalls: number;
}
export interface Feed {
  /** Called once per cycle. A rising `execute` starts a refresh; `execute` low clears done/error. */
  poll(execute: boolean, nowUnix: number): FeedPoll;
}
export const IDLE_POLL: FeedPoll = { busy: false, done: false, error: false, message: "", result: null, chargedCalls: 0 };

export interface SchedulerConfig {
  runSlots: number;
  deadlineSlots: number;
  priceCapGbpMwh: number;
  /** Seconds between refreshes while waiting (the forecast is revised during the day). */
  replanSeconds: number;
  /** Seconds before retrying a failed refresh that was not billed. */
  retrySeconds: number;
}

export const DEFAULT_CONFIG: SchedulerConfig = { runSlots: 4, deadlineSlots: 24, priceCapGbpMwh: 0, replanSeconds: 7200, retrySeconds: 60 };

export class LoadScheduler {
  state: State = "idle";
  loadEnable = false;
  /** Output to the feed: poll it with this value on the next cycle. */
  feedExecute = false;
  plan: Plan | null = null;
  plannedStartUnix = 0;
  deadlineUnix = 0;
  runEndUnix = 0;
  /** Why the load started: the plan's reason, or must_run when the latest start forced it. */
  startReason = 0;
  lastError = "";
  chargedCalls = 0;
  refreshes = 0;
  private nextFetchUnix = 0;
  private lastRequest = false;

  constructor(public cfg: SchedulerConfig = DEFAULT_CONFIG) {}

  step(nowUnix: number, request: boolean, abort: boolean, f: FeedPoll): void {
    const rising = request && !this.lastRequest;
    this.lastRequest = request;

    if (abort) {
      this.state = "idle";
      this.loadEnable = false;
      this.feedExecute = false;
      return;
    }

    const latestStart = this.deadlineUnix - this.cfg.runSlots * SLOT_SECONDS;
    switch (this.state) {
      case "idle":
        this.loadEnable = false;
        if (rising) {
          this.deadlineUnix = nowUnix + this.cfg.deadlineSlots * SLOT_SECONDS;
          this.plan = null;
          this.lastError = "";
          // No slack at all: start now and buy no data, since no forecast could change the answer.
          if (nowUnix >= this.deadlineUnix - this.cfg.runSlots * SLOT_SECONDS) this.start(nowUnix, REASON_CODE.must_run);
          else {
            this.feedExecute = true;
            this.state = "fetch";
          }
        }
        break;

      case "fetch":
        // A refresh that ended this cycle is booked first, whatever happens next.
        if (f.done || f.error) {
          this.chargedCalls += f.chargedCalls;
          this.refreshes++;
        }
        // The deadline outranks a refresh in flight: a slow or hung request must not delay the start.
        if (nowUnix >= latestStart) {
          this.feedExecute = false;
          this.start(nowUnix, REASON_CODE.must_run);
        } else if (f.done && f.result) {
          const r = f.result;
          this.plan = planWindow({
            slots: r.slots,
            runSlots: this.cfg.runSlots,
            deadlineSlots: Math.trunc((this.deadlineUnix - r.slotStartUnix) / SLOT_SECONDS),
            priceValid: r.priceValid,
            priceGbpMwh: r.priceGbpMwh,
            priceCapGbpMwh: this.cfg.priceCapGbpMwh,
          });
          this.plannedStartUnix = r.slotStartUnix + this.plan.start * SLOT_SECONDS;
          this.lastError = "";
          this.nextFetchUnix = nowUnix + this.cfg.replanSeconds;
          this.feedExecute = false;
          this.state = "wait";
        } else if (f.error) {
          this.lastError = f.message;
          this.nextFetchUnix = nowUnix + (f.chargedCalls > 0 ? this.cfg.replanSeconds : this.cfg.retrySeconds);
          this.feedExecute = false;
          this.state = "wait";
        }
        break;

      case "wait":
        if (nowUnix >= latestStart) this.start(nowUnix, REASON_CODE.must_run);
        else if (this.plan && nowUnix >= this.plannedStartUnix) this.start(nowUnix, REASON_CODE[this.plan.reason]);
        else if (nowUnix >= this.nextFetchUnix) {
          this.feedExecute = true;
          this.state = "fetch";
        }
        break;

      case "run":
        this.loadEnable = true;
        if (nowUnix >= this.runEndUnix) {
          this.loadEnable = false;
          this.state = "idle";
        }
        break;
    }
  }

  private start(nowUnix: number, reason: number) {
    this.startReason = reason;
    this.runEndUnix = nowUnix + this.cfg.runSlots * SLOT_SECONDS;
    this.loadEnable = true;
    this.state = "run";
  }
}

/** One PLC cycle, as PRG_LoadScheduler wires it: the feed first (last cycle's execute), then the scheduler. */
export function cycle(s: LoadScheduler, feed: Feed, nowUnix: number, request: boolean, abort: boolean): void {
  s.step(nowUnix, request, abort, feed.poll(s.feedExecute, nowUnix));
}

/** A Feed over the async client: one refresh per rising edge, results surfaced on later polls. */
export function asyncFeed(refresh: (nowUnix: number) => Promise<FeedResult>): Feed & { settled: () => Promise<void> } {
  let prev = false;
  let gen = 0; // a refresh abandoned by execute going low must not report into the next one
  let pending: Promise<void> | null = null;
  let out: FeedPoll = IDLE_POLL;
  return {
    poll(execute, nowUnix) {
      if (!execute) {
        if (prev) gen++;
        out = IDLE_POLL;
      } else if (!prev) {
        const mine = ++gen;
        out = { ...IDLE_POLL, busy: true };
        pending = refresh(nowUnix).then(
          (result) => void (mine === gen && (out = { ...IDLE_POLL, done: true, result, chargedCalls: result.chargedCalls })),
          (e: unknown) =>
            void (mine === gen &&
              (out = { ...IDLE_POLL, error: true, message: e instanceof Error ? e.message : String(e), chargedCalls: e instanceof FeedError ? e.chargedCalls : 0 })),
        );
      }
      prev = execute;
      return out;
    },
    settled: async () => void (await pending),
  };
}
