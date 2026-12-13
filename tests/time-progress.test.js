/**
 * The scrubber lines (src/utils/timeProgress.js): what a timer check or a
 * vote shows, as exact strings in the kit's fallback (coloured squares and
 * a 🔘 knob), where the colour and the knob's place are both visible in the
 * text.
 *
 * Run with: npm test -- tests/time-progress.test.js
 */

import { describe, test, expect } from '@jest/globals';
import { createKit, KIT_CODES } from '../src/utils/emojiKit.js';
import { timerScrubber, startScrubber, windowScrubber, urgencyColour } from '../src/utils/timeProgress.js';

const plain = createKit(null);
const MIN = 60_000;
const HOUR = 60 * MIN;

/** getTimerStatus()'s shape, as much of it as the scrubber reads */
const status = (over) => ({ duration: 119, isFallbackDuration: false, paused: false, elapsedMs: 42 * MIN, ...over });

describe('timerScrubber', () => {
  test('a playing timer: blue, the knob where it is, the time left beside it', () => {
    expect(timerScrubber(status(), { kit: plain })).toBe('▶️ 🟦🟦🟦🔘⬜⬜⬜⬜⬜⬜ `1h 17m left`');
  });

  test('paused: gold, with ⏸️', () => {
    expect(timerScrubber(status({ paused: true }), { kit: plain })).toBe('⏸️ 🟨🟨🟨🔘⬜⬜⬜⬜⬜⬜ `1h 17m left`');
  });

  test('past its duration: orange, the knob at the end', () => {
    expect(timerScrubber(status({ elapsedMs: 125 * MIN, isExpired: true }), { kit: plain })).toBe('▶️ 🟧🟧🟧🟧🟧🟧🟧🟧🟧🔘 `time\'s up`');
  });

  test('just started: the knob at the start', () => {
    expect(timerScrubber(status({ elapsedMs: 3000 }), { kit: plain })).toBe('▶️ 🔘⬜⬜⬜⬜⬜⬜⬜⬜⬜ `1h 58m left`');
  });

  test('no bar for the auto-stop backstop, or with no duration at all', () => {
    // The fallback cap says nothing about how long the film is
    expect(timerScrubber(status({ duration: 360, isFallbackDuration: true }), { kit: plain })).toBeNull();
    expect(timerScrubber(status({ duration: null }), { kit: plain })).toBeNull();
    expect(timerScrubber(null, { kit: plain })).toBeNull();
  });

  test('uses the kit\'s custom pieces once they\'re uploaded', () => {
    const reg = new Map(Object.keys(KIT_CODES).map((c, i) => [c, { id: `1${String(i).padStart(18, '0')}`, name: `es_${c}_ab12` }]));
    const out = timerScrubber(status(), { kit: createKit(reg) });
    expect(out).toMatch(/^▶️ (<:es_p[a-z]{2}_ab12:\d+>){10} `1h 17m left`$/);
    expect(out).toContain(`<:es_pbk_ab12:${reg.get('pbk').id}>`);
  });
});

describe('startScrubber (the NOW PLAYING card)', () => {
  test('the knob at the start, the length beside it', () => {
    expect(startScrubber(119, { kit: plain })).toBe('▶️ 🔘⬜⬜⬜⬜⬜⬜⬜⬜⬜ `1h 59m`');
  });

  test('nothing without a duration', () => {
    expect(startScrubber(null, { kit: plain })).toBeNull();
    expect(startScrubber(0, { kit: plain })).toBeNull();
  });
});

describe('windowScrubber (how long is left to vote)', () => {
  const start = Date.UTC(2026, 11, 12, 0);
  const end = start + 24 * HOUR;

  test.each([
    [0.99, 'green'], [0.5001, 'green'], [0.5, 'gold'], [0.2, 'gold'], [0.1, 'orange'], [0.01, 'orange'], [0, 'grey'], [-1, 'grey'],
  ])('%s of the time left is %s', (left, colour) => {
    expect(urgencyColour(left)).toBe(colour);
  });

  test('plenty of time: green, early in the bar', () => {
    expect(windowScrubber(start, end, { kit: plain, now: start + 3 * HOUR })).toBe('🟩🔘⬜⬜⬜⬜⬜⬜⬜⬜ `21h left`');
  });

  test('under half left: gold', () => {
    expect(windowScrubber(start, end, { kit: plain, now: start + 18 * HOUR })).toBe('🟨🟨🟨🟨🟨🟨🟨🔘⬜⬜ `6h left`');
  });

  test('the last stretch: orange, and never at the end while it\'s open', () => {
    expect(windowScrubber(start, end, { kit: plain, now: end - 45 * MIN })).toBe('🟧🟧🟧🟧🟧🟧🟧🟧🔘⬜ `45m left`');
    expect(windowScrubber(start, end, { kit: plain, now: end - 20_000 })).toBe('🟧🟧🟧🟧🟧🟧🟧🟧🔘⬜ `20s left`');
  });

  test('over, or closed early: grey, the knob at the end', () => {
    expect(windowScrubber(start, end, { kit: plain, now: end + MIN })).toBe('⬜⬜⬜⬜⬜⬜⬜⬜⬜🔘 `closed`');
    expect(windowScrubber(start, end, { kit: plain, now: start + HOUR, closed: true })).toBe('⬜⬜⬜⬜⬜⬜⬜⬜⬜🔘 `closed`');
  });

  test('ISO strings work as well as ms (surveys store ISO)', () => {
    expect(windowScrubber(new Date(start).toISOString(), new Date(end).toISOString(), { kit: plain, now: start + 3 * HOUR }))
      .toBe('🟩🔘⬜⬜⬜⬜⬜⬜⬜⬜ `21h left`');
  });

  test('nothing to draw without a real window', () => {
    expect(windowScrubber(null, end, { kit: plain, now: start })).toBe('');
    expect(windowScrubber(start, undefined, { kit: plain, now: start })).toBe('');
    expect(windowScrubber(end, start, { kit: plain, now: start })).toBe('');
    expect(windowScrubber('not a date', end, { kit: plain, now: start })).toBe('');
  });
});
