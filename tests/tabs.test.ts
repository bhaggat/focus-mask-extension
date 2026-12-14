import { describe, expect, it } from 'vitest';
import {
  GONE_RESUME_MS,
  ONGOING_RESUME_MS,
  ONGOING_THRESHOLD_MS,
  PAUSE_DEBOUNCE_MS,
  SHORT_RESUME_MS,
  STALE_TRACKED_TAB_MS,
  TabAudioMonitor,
  isTabAudible,
  type TabSnapshot,
} from '../src/background/tabs';

const tab = (id: number, overrides: Partial<TabSnapshot> = {}): TabSnapshot => ({
  id,
  audible: false,
  mutedInfo: { muted: false },
  discarded: false,
  frozen: false,
  ...overrides,
});

describe('isTabAudible', () => {
  it('ignores muted, discarded, and frozen tabs', () => {
    expect(isTabAudible(tab(1, { audible: true }))).toBe(true);
    expect(isTabAudible(tab(1, { audible: true, mutedInfo: { muted: true } }))).toBe(false);
    expect(isTabAudible(tab(1, { audible: true, discarded: true }))).toBe(false);
    expect(isTabAudible(tab(1, { audible: true, frozen: true }))).toBe(false);
  });
});

describe('TabAudioMonitor', () => {
  it('ignores brief blips shorter than the pause delay', () => {
    const m = new TabAudioMonitor(false, undefined, 0);
    expect(m.observe([tab(1, { audible: true })], 0)).toEqual({
      changed: null,
      pendingAt: PAUSE_DEBOUNCE_MS,
      pendingTarget: true,
    });
    expect(m.observe([tab(1, { audible: true })], 1000).changed).toBeNull();
    expect(m.observe([tab(1, { audible: false })], 1200)).toEqual({
      changed: null,
      pendingAt: null,
      pendingTarget: null,
    });
    expect(m.value).toBe(false);
  });

  it('pauses after sustained audio and resumes after short quiet when tab stays open', () => {
    const m = new TabAudioMonitor(false, undefined, 0);
    m.observe([tab(1, { audible: true })], 0);
    // Repeated audible readings do not reset the pause timer.
    expect(m.observe([tab(1, { audible: true })], 1000).pendingAt).toBe(PAUSE_DEBOUNCE_MS);
    expect(m.observe([tab(1, { audible: true })], PAUSE_DEBOUNCE_MS)).toEqual({
      changed: true,
      pendingAt: null,
      pendingTarget: null,
    });
    expect(m.value).toBe(true);

    // Tab stops playing audio while staying open (short single burst).
    const quietStart = 2000;
    const r = m.observe([tab(1, { audible: false })], quietStart);
    expect(r).toEqual({
      changed: null,
      pendingAt: quietStart + SHORT_RESUME_MS,
      pendingTarget: false,
    });
    expect(m.observe([tab(1, { audible: false })], quietStart + SHORT_RESUME_MS - 1).changed).toBeNull();
    expect(m.observe([tab(1, { audible: false })], quietStart + SHORT_RESUME_MS)).toEqual({
      changed: false,
      pendingAt: null,
      pendingTarget: null,
    });
    expect(m.value).toBe(false);
  });

  it('resumes promptly when the audible tab is closed or muted', () => {
    const m = new TabAudioMonitor(false, undefined, 0);
    m.observe([tab(1, { audible: true })], 0);
    m.observe([tab(1, { audible: true })], PAUSE_DEBOUNCE_MS);
    expect(m.value).toBe(true);

    // Closed:
    const closedAt = 3000;
    expect(m.observe([], closedAt)).toEqual({
      changed: null,
      pendingAt: closedAt + GONE_RESUME_MS,
      pendingTarget: false,
    });
    expect(m.observe([], closedAt + GONE_RESUME_MS).changed).toBe(false);

    // Muted:
    m.observe([tab(2, { audible: true })], 10_000);
    m.observe([tab(2, { audible: true })], 10_000 + PAUSE_DEBOUNCE_MS);
    expect(m.value).toBe(true);
    const mutedAt = 25_000;
    expect(m.observe([tab(2, { audible: true, mutedInfo: { muted: true } })], mutedAt)).toEqual({
      changed: null,
      pendingAt: mutedAt + GONE_RESUME_MS,
      pendingTarget: false,
    });
    expect(m.observe([tab(2, { audible: true, mutedInfo: { muted: true } })], mutedAt + GONE_RESUME_MS).changed).toBe(false);
  });

  it('holds auto-pause across long silences during an ongoing meeting (intermittent bursts)', () => {
    const m = new TabAudioMonitor(false, undefined, 0);
    // Burst 1: someone says "hey"
    m.observe([tab(1, { audible: true })], 0);
    m.observe([tab(1, { audible: true })], PAUSE_DEBOUNCE_MS);
    expect(m.value).toBe(true);

    // Short silence (3s < SHORT_RESUME_MS)
    m.observe([tab(1, { audible: false })], 2000);
    expect(m.observe([tab(1, { audible: false })], 5000).changed).toBeNull();

    // Burst 2: another speaker talks -> classified as ongoing conversation
    m.observe([tab(1, { audible: true })], 5500);
    expect(m.state.burstCount).toBe(2);

    // Long silence (20s < ONGOING_RESUME_MS): must stay paused!
    const silenceAt = 7000;
    expect(m.observe([tab(1, { audible: false })], silenceAt).pendingAt).toBe(silenceAt + ONGOING_RESUME_MS);
    expect(m.observe([tab(1, { audible: false })], silenceAt + 20_000).changed).toBeNull();
    expect(m.value).toBe(true);

    // Unrelated tab opening/closing does NOT reset or shorten the ongoing hold.
    expect(m.observe([tab(1, { audible: false }), tab(9, { audible: false })], silenceAt + 21_000).pendingAt).toBe(
      silenceAt + ONGOING_RESUME_MS,
    );

    // Someone speaks again at 28s: cancels pending resume!
    expect(m.observe([tab(1, { audible: true })], silenceAt + 28_000)).toEqual({
      changed: null,
      pendingAt: null,
      pendingTarget: null,
    });
    expect(m.value).toBe(true);

    // Continuous silence past ONGOING_RESUME_MS finally resumes.
    const endedAt = silenceAt + 30_000;
    m.observe([tab(1, { audible: false })], endedAt);
    expect(m.observe([tab(1, { audible: false })], endedAt + ONGOING_RESUME_MS).changed).toBe(false);
  });

  it('treats sustained audio longer than ONGOING_THRESHOLD_MS as an ongoing session', () => {
    const m = new TabAudioMonitor(false, undefined, 0);
    m.observe([tab(1, { audible: true })], 0);
    m.observe([tab(1, { audible: true })], PAUSE_DEBOUNCE_MS);
    m.observe([tab(1, { audible: true })], ONGOING_THRESHOLD_MS + 1000);

    const quietAt = ONGOING_THRESHOLD_MS + 2000;
    const res = m.observe([tab(1, { audible: false })], quietAt);
    expect(res.pendingAt).toBe(quietAt + ONGOING_RESUME_MS);
    expect(m.observe([tab(1, { audible: false })], quietAt + ONGOING_RESUME_MS - 1).changed).toBeNull();
    expect(m.observe([tab(1, { audible: false })], quietAt + ONGOING_RESUME_MS).changed).toBe(false);
  });

  it('tightens the resume deadline immediately if an open silent meeting tab is closed or muted', () => {
    const m = new TabAudioMonitor(false, undefined, 0);
    m.observe([tab(1, { audible: true })], 0);
    m.observe([tab(1, { audible: true })], PAUSE_DEBOUNCE_MS);
    m.observe([tab(1, { audible: true })], ONGOING_THRESHOLD_MS);

    const quietAt = 15_000;
    expect(m.observe([tab(1, { audible: false })], quietAt).pendingAt).toBe(quietAt + ONGOING_RESUME_MS);

    // 5s later, user closes the meeting tab -> quietSince + GONE_RESUME_MS already passed -> resumes immediately.
    expect(m.observe([], quietAt + 5000).changed).toBe(false);
  });

  it('prunes stale tracked tabs so an old silent tab does not delay resume when the meeting tab closes', () => {
    const m = new TabAudioMonitor(false, undefined, 0);
    m.observe([tab(1, { audible: true }), tab(2, { audible: true })], 0);
    m.observe([tab(1, { audible: true }), tab(2, { audible: true })], PAUSE_DEBOUNCE_MS);

    // Tab 2 goes silent while Tab 1 keeps the meeting alive past STALE_TRACKED_TAB_MS.
    m.observe([tab(1, { audible: true }), tab(2, { audible: false })], STALE_TRACKED_TAB_MS + 5000);
    expect(m.state.trackedTabs[2]).toBeUndefined();
    expect(m.state.trackedTabs[1]).toBeDefined();

    // Closing Tab 1 resumes in GONE_RESUME_MS even though Tab 2 is still open.
    const closedAt = STALE_TRACKED_TAB_MS + 6000;
    expect(m.observe([tab(2, { audible: false })], closedAt).pendingAt).toBe(closedAt + GONE_RESUME_MS);
    expect(m.observe([tab(2, { audible: false })], closedAt + GONE_RESUME_MS).changed).toBe(false);
  });

  it('preserves ongoing meeting state across MV3 worker restarts and tab replacement', () => {
    const m1 = new TabAudioMonitor(false, undefined, 0);
    m1.observe([tab(10, { audible: true })], 0);
    m1.observe([tab(10, { audible: true })], PAUSE_DEBOUNCE_MS);
    m1.observe([tab(10, { audible: true })], ONGOING_THRESHOLD_MS);
    const saved = JSON.parse(JSON.stringify(m1.state));

    // Worker restarts and tab 10 is replaced by tab 11 during a 10s quiet moment.
    const m2 = new TabAudioMonitor(saved);
    m2.replaceTab(10, 11);
    const quietAt = 20_000;
    expect(m2.observe([tab(11, { audible: false })], quietAt).pendingAt).toBe(quietAt + ONGOING_RESUME_MS);
    expect(m2.observe([tab(11, { audible: false })], quietAt + 10_000).changed).toBeNull();
    expect(m2.value).toBe(true);

    // If the worker wakes up after pendingAt already passed, it commits resume immediately.
    expect(m2.observe([tab(11, { audible: false })], quietAt + ONGOING_RESUME_MS + 2000).changed).toBe(false);
  });
});
