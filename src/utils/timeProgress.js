/**
 * Progress bars for things with a set duration: a video player's scrubber
 * (emojiKit's `scrubber`), with the number beside it in text.
 *
 * Every bar here is a snapshot. Nothing edits a message to move it (Doug's
 * call, 2026-12-12: the bar is for checking — /timer status, how long is
 * left to vote — not a live display), so wherever a card can sit for a
 * while, keep Discord's own `<t:…:R>` beside it: that counts down live in
 * every client, and the bar only has to be right when it was drawn.
 *
 * The number beside the bar is the kit's rule: a screen reader reads a
 * custom emoji by its name, and the fallback squares have to stand alone.
 */
import { liveKit, pill } from './emojiKit.js';
import { formatDurationHuman, formatMinutesHuman } from './timerManager.js';

/** Ten segments: the kit's bar width, and room for ▶️ and a pill on a phone */
export const SCRUBBER_WIDTH = 10;

/**
 * A countdown window's colour from the share of its time still left:
 * green with more than half to go, gold under half, orange in the last
 * tenth, grey once it's over.
 */
export function urgencyColour(fractionLeft) {
  if (!(fractionLeft > 0)) return 'grey';
  if (fractionLeft > 0.5) return 'green';
  if (fractionLeft > 0.1) return 'gold';
  return 'orange';
}

/**
 * A running watch-party timer's scrubber, for /timer status:
 *   ▶️ <bar> `1h 16m left`
 *
 * Null unless the duration is real (a looked-up runtime or one someone
 * typed). The fallback is the server's auto-stop cap, a backstop against a
 * timer running forever: a bar drawn against it would claim the film is six
 * hours long.
 *
 * Position is `elapsedMs`, which leaves out time spent paused — never
 * now − startTime. Paused time leaking into a timer's elapsed figure is how
 * watch history was once corrupted.
 *
 * Blue while playing, gold while paused, orange once past its duration.
 *
 * @param {object} status - getTimerStatus()'s result
 */
export function timerScrubber(status, { kit = liveKit(), width = SCRUBBER_WIDTH } = {}) {
  if (!status?.duration || status.isFallbackDuration) return null;
  const totalMs = status.duration * 60_000;
  const elapsedMs = Math.max(0, Number(status.elapsedMs) || 0);
  const over = elapsedMs >= totalMs;
  const colour = status.paused ? 'gold' : over ? 'orange' : 'blue';
  const bar = kit.scrubber(elapsedMs, totalMs, { width, colour });
  const left = over ? 'time\'s up' : `${formatDurationHuman(totalMs - elapsedMs)} left`;
  return `${status.paused ? '⏸️' : '▶️'} ${bar} ${pill(left)}`;
}

/**
 * A timer that has just started, for the NOW PLAYING card: the knob at the
 * start and the length beside it. It shows how long the film runs; the card
 * is never edited, so it doesn't pretend to track anything.
 *   ▶️ <bar> `1h 59m`
 */
export function startScrubber(durationMinutes, { kit = liveKit(), width = SCRUBBER_WIDTH } = {}) {
  if (!(durationMinutes > 0)) return null;
  return `▶️ ${kit.scrubber(0, durationMinutes, { width, colour: 'blue' })} ${pill(formatMinutesHuman(durationMinutes))}`;
}

/** A time as epoch ms, from ms or an ISO string; NaN if neither */
function toMs(t) {
  if (typeof t === 'number') return t;
  if (typeof t === 'string' && t) return Date.parse(t);
  if (t instanceof Date) return t.getTime();
  return NaN;
}

/**
 * How far through a window (a vote, a survey, a siege) things are, for
 * someone checking how long they have:
 *   <bar> `2h 10m left`      (coloured by urgencyColour)
 *   <bar> `closed`           (grey, the knob at the end)
 *
 * '' when the window has no start, no end, or ends before it starts.
 *
 * @param {number|string|Date} start
 * @param {number|string|Date} end
 * @param {object} [opts]
 * @param {boolean} [opts.closed] - over, whatever the clock says (closed early)
 */
export function windowScrubber(start, end, { kit = liveKit(), now = Date.now(), closed = false, width = SCRUBBER_WIDTH } = {}) {
  const s = toMs(start);
  const e = toMs(end);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return '';
  const total = e - s;
  const leftMs = Math.max(0, e - now);
  if (closed || leftMs <= 0) {
    return `${kit.scrubber(total, total, { width, colour: 'grey' })} ${pill('closed')}`;
  }
  const done = Math.min(total, Math.max(0, now - s));
  const bar = kit.scrubber(done, total, { width, colour: urgencyColour(leftMs / total) });
  return `${bar} ${pill(`${formatDurationHuman(leftMs)} left`)}`;
}
