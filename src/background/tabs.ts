/**
 * Detects and tracks audible browser tabs without requiring the `tabs` permission.
 * `audible`, `mutedInfo`, `discarded`, `frozen`, and `id` are all readable without it.
 * Our own playback lives in an offscreen document, which is not a tab, so it never
 * triggers this.
 */

export const PAUSE_DEBOUNCE_MS = 1500;
/** Tab was closed, muted, discarded, or frozen: resume promptly. */
export const GONE_RESUME_MS = 1500;
/** Tab is still open and unmuted after a brief single burst: tolerate a short pause. */
export const SHORT_RESUME_MS = 5000;
/** Tab is still open and unmuted during an ongoing session/meeting: tolerate long silences. */
export const ONGOING_RESUME_MS = 30_000;
/** Sustained audible span (ms) before an episode is classified as an ongoing session. */
export const ONGOING_THRESHOLD_MS = 12_000;
/** Prune a tracked tab if it has been silent this long while other tabs kept the episode alive. */
export const STALE_TRACKED_TAB_MS = 60_000;

export interface TabSnapshot {
  id?: number;
  audible?: boolean;
  mutedInfo?: { muted?: boolean };
  discarded?: boolean;
  frozen?: boolean;
}

export interface TabMonitorDelays {
  pause: number;
  goneResume: number;
  shortResume: number;
  ongoingResume: number;
  ongoingThreshold: number;
  staleTrackedTab: number;
}

export const DEFAULT_MONITOR_DELAYS: TabMonitorDelays = {
  pause: PAUSE_DEBOUNCE_MS,
  goneResume: GONE_RESUME_MS,
  shortResume: SHORT_RESUME_MS,
  ongoingResume: ONGOING_RESUME_MS,
  ongoingThreshold: ONGOING_THRESHOLD_MS,
  staleTrackedTab: STALE_TRACKED_TAB_MS,
};

/** Serializable state persisted in chrome.storage.session across MV3 worker restarts. */
export interface TabMonitorState {
  stable: boolean;
  episodeStartedAt: number | null;
  lastAudibleAt: number | null;
  burstCount: number;
  currentlyAudible: boolean;
  quietSince: number | null;
  pauseArmedAt: number | null;
  trackedTabs: Record<number, number>;
  pendingAt: number | null;
  pendingTarget: boolean | null;
}

export interface ObserveResult {
  /** Non-null when `stable` transitioned to true or false. */
  changed: boolean | null;
  /** Timestamp when the next timer check is needed, or null if idle. */
  pendingAt: number | null;
  /** Target stable value for `pendingAt`. */
  pendingTarget: boolean | null;
}

export function isTabAudible(t: TabSnapshot): boolean {
  return !!t.audible && !t.mutedInfo?.muted && !t.discarded && !t.frozen;
}

export function isTabOpenAndUnmuted(t: TabSnapshot): boolean {
  return !t.mutedInfo?.muted && !t.discarded && !t.frozen;
}

export async function anyAudibleTab(): Promise<boolean> {
  const tabs = await chrome.tabs.query({ audible: true });
  return tabs.some(isTabAudible);
}

export function initialMonitorState(stable = false, now = Date.now()): TabMonitorState {
  return {
    stable,
    episodeStartedAt: stable ? now : null,
    lastAudibleAt: stable ? now : null,
    burstCount: stable ? 1 : 0,
    currentlyAudible: false,
    quietSince: null,
    pauseArmedAt: null,
    trackedTabs: {},
    pendingAt: null,
    pendingTarget: null,
  };
}

/**
 * Tracks audible tabs across an episode so brief silences during an ongoing meeting
 * do not cause premature resumes, while closing or muting the tab resumes promptly.
 */
export class TabAudioMonitor {
  private s: TabMonitorState;

  constructor(
    initial: TabMonitorState | boolean = false,
    private delays: TabMonitorDelays = DEFAULT_MONITOR_DELAYS,
    now = Date.now(),
  ) {
    this.s = typeof initial === 'boolean' ? initialMonitorState(initial, now) : { ...initial, trackedTabs: { ...initial.trackedTabs } };
  }

  get state(): TabMonitorState {
    return this.s;
  }

  get value(): boolean {
    return this.s.stable;
  }

  replaceTab(removedId: number, addedId: number): void {
    const ts = this.s.trackedTabs[removedId];
    if (ts === undefined) return;
    delete this.s.trackedTabs[removedId];
    if (addedId >= 0) this.s.trackedTabs[addedId] = ts;
  }

  observe(tabs: TabSnapshot[], now = Date.now()): ObserveResult {
    const audibleTabs = tabs.filter(isTabAudible);
    const audibleNow = audibleTabs.length > 0;

    const byId = new Map<number, TabSnapshot>();
    for (const t of tabs) {
      if (typeof t.id === 'number' && t.id >= 0) byId.set(t.id, t);
    }

    const nextTracked: Record<number, number> = {};
    for (const [rawId, lastSeen] of Object.entries(this.s.trackedTabs)) {
      const id = Number(rawId);
      const tab = byId.get(id);
      if (!tab || !isTabOpenAndUnmuted(tab)) continue;
      if (now - lastSeen > this.delays.staleTrackedTab) continue;
      nextTracked[id] = lastSeen;
    }
    for (const t of audibleTabs) {
      if (typeof t.id === 'number' && t.id >= 0) nextTracked[t.id] = now;
    }

    if (!this.s.stable) {
      if (!audibleNow) {
        this.s = initialMonitorState(false, now);
        return { changed: null, pendingAt: null, pendingTarget: null };
      }

      const pauseArmedAt = this.s.pauseArmedAt ?? now;
      const episodeStartedAt = this.s.episodeStartedAt ?? pauseArmedAt;
      const pendingAt =
        this.s.pendingTarget === true && this.s.pendingAt !== null
          ? this.s.pendingAt
          : now + this.delays.pause;

      if (now >= pendingAt) {
        this.s = {
          stable: true,
          episodeStartedAt,
          lastAudibleAt: now,
          burstCount: Math.max(1, this.s.burstCount),
          currentlyAudible: true,
          quietSince: null,
          pauseArmedAt: null,
          trackedTabs: nextTracked,
          pendingAt: null,
          pendingTarget: null,
        };
        return { changed: true, pendingAt: null, pendingTarget: null };
      }

      this.s = {
        stable: false,
        episodeStartedAt,
        lastAudibleAt: now,
        burstCount: 1,
        currentlyAudible: true,
        quietSince: null,
        pauseArmedAt,
        trackedTabs: nextTracked,
        pendingAt,
        pendingTarget: true,
      };
      return { changed: null, pendingAt, pendingTarget: true };
    }

    // Currently auto-paused (stable === true)
    if (audibleNow) {
      const burstCount = this.s.currentlyAudible ? Math.max(1, this.s.burstCount) : this.s.burstCount + 1;
      this.s = {
        stable: true,
        episodeStartedAt: this.s.episodeStartedAt ?? now,
        lastAudibleAt: now,
        burstCount,
        currentlyAudible: true,
        quietSince: null,
        pauseArmedAt: null,
        trackedTabs: nextTracked,
        pendingAt: null,
        pendingTarget: null,
      };
      return { changed: null, pendingAt: null, pendingTarget: null };
    }

    // Currently auto-paused and all tabs are silent right now
    const quietSince = this.s.quietSince ?? now;
    const hasOpenTrackedTab = Object.keys(nextTracked).length > 0;
    const episodeSpan =
      this.s.lastAudibleAt !== null && this.s.episodeStartedAt !== null
        ? this.s.lastAudibleAt - this.s.episodeStartedAt
        : 0;
    const isOngoing = this.s.burstCount >= 2 || episodeSpan >= this.delays.ongoingThreshold;

    const delay = !hasOpenTrackedTab
      ? this.delays.goneResume
      : isOngoing
        ? this.delays.ongoingResume
        : this.delays.shortResume;

    const desiredDeadline = quietSince + delay;
    const pendingAt =
      this.s.pendingTarget === false && this.s.pendingAt !== null
        ? Math.min(this.s.pendingAt, desiredDeadline)
        : desiredDeadline;

    if (now >= pendingAt) {
      this.s = initialMonitorState(false, now);
      return { changed: false, pendingAt: null, pendingTarget: null };
    }

    this.s = {
      stable: true,
      episodeStartedAt: this.s.episodeStartedAt,
      lastAudibleAt: this.s.lastAudibleAt,
      burstCount: this.s.burstCount,
      currentlyAudible: false,
      quietSince,
      pauseArmedAt: null,
      trackedTabs: nextTracked,
      pendingAt,
      pendingTarget: false,
    };
    return { changed: null, pendingAt, pendingTarget: false };
  }
}
