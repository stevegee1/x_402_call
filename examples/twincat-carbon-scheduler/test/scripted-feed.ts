/**
 * The fake feed the schedule vectors define, with the same semantics PRG_SelfTest's generated
 * fake has on the PLC: answers each rising execute at once from the script (last answer repeats).
 */
import { SLOT_SECONDS, slotStart } from "../src/time";
import { type Feed, type FeedPoll, IDLE_POLL } from "../src/scheduler";
import { SCRIPTED_HORIZON, type ScheduleAnswer } from "../src/tcpou";

export function scriptedFeed(answers: ScheduleAnswer[], t0: number): Feed & { refreshes: number[] } {
  let prev = false;
  let out: FeedPoll = IDLE_POLL;
  const feed: Feed & { refreshes: number[] } = {
    refreshes: [],
    poll(execute, now) {
      if (!execute) out = IDLE_POLL;
      else if (!prev) {
        feed.refreshes.push(now);
        const a = answers[Math.min(feed.refreshes.length, answers.length) - 1]!;
        if ("hang" in a) out = { ...IDLE_POLL, busy: true };
        else if ("error" in a) out = { ...IDLE_POLL, error: true, message: a.error, chargedCalls: a.charged };
        else {
          const start = slotStart(now);
          const base = (start - t0) / SLOT_SECONDS;
          const slots = Array.from({ length: SCRIPTED_HORIZON }, (_, i) => {
            const d = a.forecast.dips.find((d) => base + i >= d.slot && base + i < d.slot + d.len);
            return { gco2: d ? d.gco2 : a.forecast.base, valid: true };
          });
          out = { ...IDLE_POLL, done: true, chargedCalls: 2, result: { slotStartUnix: start, slots, priceValid: false, priceGbpMwh: 0, chargedCalls: 2 } };
        }
      }
      prev = execute;
      return out;
    },
  };
  return feed;
}
