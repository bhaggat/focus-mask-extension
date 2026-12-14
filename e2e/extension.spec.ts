import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { audible, badge, DIST, expect, noisyTab, restartWorker, silent, test, type Ext } from './fixtures';
import { BUILTIN_SOUNDS } from '../src/shared/sounds';

test.describe.configure({ mode: 'serial' });

test('install: service worker runs, onboarding tab opens, no tabs permission requested', async ({ ext }) => {
  const manifest = JSON.parse(readFileSync(join(DIST, 'manifest.json'), 'utf8'));
  expect(manifest.manifest_version).toBe(3);
  expect(manifest.permissions).not.toContain('tabs');
  expect(manifest.host_permissions).toBeUndefined();

  const welcome = ext.ctx.pages().find((p) => p.url().includes('options.html?welcome=1'))
    ?? (await ext.ctx.waitForEvent('page', { predicate: (p) => p.url().includes('options.html?welcome=1') }));
  await expect(welcome.getByText('Welcome to FocusMask')).toBeVisible();
  await welcome.getByRole('button', { name: /Got it/ }).click();
  await expect(welcome.getByText('Welcome to FocusMask')).toBeHidden();
  await expect.poll(async () => (await ext.state()).settings.onboarded).toBe(true);
});

test('popup: play starts real audio that survives the popup closing', async ({ ext }) => {
  const popup = await ext.ctx.newPage();
  await popup.goto(ext.url('popup.html'));
  await expect(popup.getByTestId('status')).toHaveText(/Paused/);
  await popup.getByTestId('toggle').click();
  await expect(popup.getByTestId('status')).toHaveText(/Playing/);
  await ext.waitAudio(audible);
  await popup.close();
  await new Promise((r) => setTimeout(r, 1500));
  const s = await ext.waitAudio(audible);
  expect(s?.soundId).toBe('brown');
  expect(s?.contextState).toBe('running');

  // Pause via the same toggle path the shortcut uses.
  await ext.msg({ type: 'toggle' });
  await ext.waitAudio(silent);
});

test('every built-in sound synthesizes and plays', async ({ ext }) => {
  for (const s of BUILTIN_SOUNDS) {
    await ext.msg({ type: 'select', soundId: s.id, play: true });
    const st = await ext.waitAudio((a) => audible(a) && a?.soundId === s.id, 20000);
    expect(st?.error).toBeNull();
  }
});

test('volume changes apply live and persist', async ({ ext }) => {
  await ext.msg({ type: 'play' });
  await ext.waitAudio(audible);
  await ext.msg({ type: 'volume', volume: 1, persist: true });
  await new Promise((r) => setTimeout(r, 800));
  const loud = (await ext.audio())!.rms;
  await ext.msg({ type: 'volume', volume: 0.2, persist: true });
  await new Promise((r) => setTimeout(r, 800));
  const quiet = (await ext.audio())!.rms;
  expect(quiet).toBeLessThan(loud * 0.25);
  expect((await ext.state()).settings.volume).toBe(0.2);
});

test('auto-pause: another audible tab pauses, quiet resumes; muted tabs and toggle-off are ignored', async ({ ext }) => {
  await ext.msg({ type: 'select', soundId: 'pink', play: true });
  await ext.waitAudio(audible);

  const tab = await noisyTab(ext.ctx);
  const paused = await ext.waitState((s) => s.tabAudible, 15000);
  expect(paused.manual).toBe(false);
  await ext.waitAudio(silent);

  await tab.stop();
  await ext.waitState((s) => !s.tabAudible, 15000);
  await ext.waitAudio(audible);
  await tab.page.close();

  // Muted tab: ignored.
  const muted = await noisyTab(ext.ctx);
  await ext.sw.evaluate(async () => {
    const [t] = await chrome.tabs.query({ title: 'noisy' });
    // Without the tabs permission, title is hidden; fall back to the most recent non-extension tab.
    const tabs = await chrome.tabs.query({});
    const target = t ?? tabs.filter((x) => x.id !== undefined).at(-1);
    await chrome.tabs.update(target!.id!, { muted: true });
  });
  await new Promise((r) => setTimeout(r, 4000));
  expect((await ext.state()).state.tabAudible).toBe(false);
  expect(audible(await ext.audio())).toBe(true);
  await muted.page.close();

  // Setting off: ignored.
  await ext.msg({ type: 'settings', patch: { autoPause: false } });
  const loud = await noisyTab(ext.ctx);
  await new Promise((r) => setTimeout(r, 4000));
  expect(audible(await ext.audio())).toBe(true);
  await loud.page.close();
  await ext.msg({ type: 'settings', patch: { autoPause: true } });
});

test('pressing play during an audible tab overrides auto-pause', async ({ ext }) => {
  await ext.msg({ type: 'play' });
  const tab = await noisyTab(ext.ctx);
  await ext.waitState((s) => s.tabAudible);
  await ext.waitAudio(silent);
  await ext.msg({ type: 'play' });
  await ext.waitAudio(audible);
  await new Promise((r) => setTimeout(r, 3000));
  expect(audible(await ext.audio())).toBe(true);
  await tab.page.close();
});

test('auto-pause: ongoing meeting survives silence gaps and worker restart, then resumes promptly on close', async ({ ext }) => {
  await ext.msg({ type: 'select', soundId: 'brown', play: true });
  await ext.waitAudio(audible);

  const page = await ext.ctx.newPage();
  await page.goto('data:text/html,<title>meeting</title><h1>meeting</h1>');
  await page.evaluate(async () => {
    const ac = new AudioContext();
    const osc = ac.createOscillator();
    const g = ac.createGain();
    g.gain.value = 0.2;
    osc.connect(g).connect(ac.destination);
    osc.start();
    await ac.resume();
    (window as unknown as { __setSpeaking: (on: boolean) => Promise<void> }).__setSpeaking = (on) =>
      on ? ac.resume() : ac.suspend();
  });
  const setSpeaking = (on: boolean) =>
    page.evaluate((v) => (window as unknown as { __setSpeaking: (b: boolean) => Promise<void> }).__setSpeaking(v), on);

  // Burst 1: pauses FocusMask.
  await ext.waitState((s) => s.tabAudible, 15_000);
  await ext.waitAudio(silent);

  // Brief pause in conversation (~3.5s), then speaker 2 talks -> classified as ongoing meeting.
  await setSpeaking(false);
  await new Promise((r) => setTimeout(r, 3500));
  expect((await ext.state()).state.tabAudible).toBe(true);
  await setSpeaking(true);
  await new Promise((r) => setTimeout(r, 1500));

  // Long silence (8s) across a service-worker restart must stay paused.
  await setSpeaking(false);
  await new Promise((r) => setTimeout(r, 4000));
  await restartWorker(ext);
  await new Promise((r) => setTimeout(r, 4000));
  expect((await ext.state()).state.tabAudible).toBe(true);
  expect(silent(await ext.audio())).toBe(true);

  // Closing the meeting tab resumes promptly instead of waiting out the ongoing hold.
  await page.close();
  await ext.waitState((s) => !s.tabAudible, 8000);
  await ext.waitAudio(audible);
});

test('break reminder: pauses for the break, notifies, resumes after; play ends break early', async ({ ext }) => {
  await ext.msg({ type: 'select', soundId: 'rain', play: true });
  await ext.waitAudio(audible);
  const { state } = await ext.msg({ type: 'settings', patch: { breakEnabled: true, breakIntervalMin: 30, breakLengthMin: 5 } });
  expect(state.nextBreakAt).toBeGreaterThan(Date.now() + 29 * 60_000);
  const alarm = await ext.sw.evaluate(() => chrome.alarms.get('break-start'));
  expect(alarm?.scheduledTime).toBeGreaterThan(Date.now() + 29 * 60_000);

  // Fast-forward: fire the break now (unpacked extensions allow short alarms).
  await ext.sw.evaluate(() => chrome.alarms.create('break-start', { when: Date.now() + 200 }));
  const onBreak = await ext.waitState((s) => s.breakActive);
  expect(onBreak.breakEndsAt).toBeGreaterThan(Date.now() + 4 * 60_000);
  await ext.waitAudio(silent);
  const notifs = await ext.sw.evaluate(() => chrome.notifications.getAll());
  expect(Object.keys(notifs)).toContain('focusmask-break');

  // Break ends on its timer -> resumes and schedules the next one.
  await ext.sw.evaluate(() => chrome.alarms.create('break-end', { when: Date.now() + 200 }));
  const after = await ext.waitState((s) => !s.breakActive && !!s.nextBreakAt);
  expect(after.nextBreakAt).toBeGreaterThan(Date.now() + 29 * 60_000);
  await ext.waitAudio(audible);

  // Next break; user presses play mid-break -> break ends early.
  await ext.sw.evaluate(() => chrome.alarms.create('break-start', { when: Date.now() + 200 }));
  await ext.waitState((s) => s.breakActive);
  await ext.waitAudio(silent);
  await ext.msg({ type: 'play' });
  await ext.waitState((s) => !s.breakActive && !!s.nextBreakAt);
  await ext.waitAudio(audible);
  expect(await ext.sw.evaluate(() => chrome.alarms.get('break-end'))).toBeFalsy();

  // Break while manually paused: notification still fires, nothing resumes afterwards.
  await ext.msg({ type: 'pause' });
  await ext.sw.evaluate(() => chrome.alarms.create('break-start', { when: Date.now() + 200 }));
  await ext.waitState((s) => s.breakActive);
  await ext.sw.evaluate(() => chrome.alarms.create('break-end', { when: Date.now() + 200 }));
  const end = await ext.waitState((s) => !s.breakActive);
  expect(end.manual).toBe(true);
  expect(silent(await ext.audio())).toBe(true);

  // Disabling clears alarms.
  await ext.msg({ type: 'settings', patch: { breakEnabled: false } });
  expect(await ext.sw.evaluate(() => chrome.alarms.getAll())).toEqual([]);
  expect((await ext.state()).state.nextBreakAt).toBeNull();
});

test('keyboard shortcut is registered', async ({ ext }) => {
  const cmds = await ext.sw.evaluate(() => chrome.commands.getAll());
  const toggle = cmds.find((c) => c.name === 'toggle-playback');
  expect(toggle?.shortcut).toMatch(/Alt\+Shift\+M/);
});

test('options page: library cards and settings UI drive the real extension', async ({ ext }) => {
  const page = await ext.ctx.newPage();
  await page.goto(ext.url('options.html'));
  await page.getByRole('button', { name: /Ocean/ }).click();
  await ext.waitAudio((a) => audible(a) && a?.soundId === 'ocean');
  await page.locator('#autopause-toggle').click();
  await expect.poll(async () => (await ext.state()).settings.autoPause).toBe(false);
  await page.locator('#autopause-toggle').click();
  await page.locator('#breaks-toggle').click();
  await expect(page.getByTestId('next-break')).toHaveText(/Next break at/);
  await page.getByRole('group', { name: 'Break interval' }).getByRole('button', { name: '25 min' }).click();
  await expect.poll(async () => (await ext.state()).settings.breakIntervalMin).toBe(25);
  await expect(page.getByTestId('next-break')).toHaveText(/in 2[45] min/);
});

test('toolbar badge + tooltip reflect playing, auto-pause, break and paused', async ({ ext }) => {
  await expect.poll(async () => (await badge(ext)).text).toBe('');
  await ext.msg({ type: 'select', soundId: 'rain', play: true });
  await expect.poll(() => badge(ext)).toEqual({ text: 'ON', title: 'FocusMask — Playing Rain' });

  const tab = await noisyTab(ext.ctx);
  await expect.poll(async () => (await badge(ext)).text).toBe('II');
  expect((await badge(ext)).title).toMatch(/Auto-paused/);
  await tab.page.close();
  await expect.poll(async () => (await badge(ext)).text).toBe('ON');

  await ext.msg({ type: 'settings', patch: { breakEnabled: true } });
  await ext.sw.evaluate(() => chrome.alarms.create('break-start', { when: Date.now() + 200 }));
  await expect.poll(async () => (await badge(ext)).text).toBe('BRK');
  await ext.msg({ type: 'endBreak' });
  await expect.poll(async () => (await badge(ext)).text).toBe('ON');

  await ext.msg({ type: 'pause' });
  await expect.poll(() => badge(ext)).toEqual({ text: '', title: 'FocusMask — Paused' });
  await ext.msg({ type: 'settings', patch: { breakEnabled: false } });
});

test('worker restart after reload/update: pending break alarm is adopted, not shown as "Breaks off"', async ({ ext }) => {
  const { state } = await ext.msg({ type: 'settings', patch: { breakEnabled: true, breakIntervalMin: 45 } });
  const scheduled = state.nextBreakAt;
  expect(scheduled).toBeGreaterThan(Date.now() + 44 * 60_000);

  await restartWorker(ext, { wipeSession: true });
  const after = await ext.waitState((s) => s.nextBreakAt !== null, 5000);
  expect(after.nextBreakAt).toBe(scheduled);
  expect((await ext.sw.evaluate(() => chrome.alarms.get('break-start')))?.scheduledTime).toBe(scheduled);

  // Popup shows the countdown rather than "Breaks off".
  const popup = await ext.ctx.newPage();
  await popup.goto(ext.url('popup.html'));
  await expect(popup.getByText(/Next in 4[45] min/)).toBeVisible();
  await popup.close();
});

test('worker restart with an active break whose end alarm was lost: break ends instead of sticking', async ({ ext }) => {
  await ext.msg({ type: 'select', soundId: 'brown', play: true });
  await ext.msg({ type: 'settings', patch: { breakEnabled: true, breakIntervalMin: 30 } });
  await ext.sw.evaluate(() => chrome.alarms.create('break-start', { when: Date.now() + 200 }));
  await ext.waitState((s) => s.breakActive);
  await ext.waitAudio(silent);

  // Lose the end alarm and pretend the break should already be over.
  await ext.helper.evaluate(async () => {
    await chrome.alarms.clear('break-end');
    const { runtime } = await chrome.storage.session.get('runtime');
    await chrome.storage.session.set({ runtime: { ...(runtime as object), breakEndsAt: Date.now() - 1000 } });
  });
  await restartWorker(ext);
  const s = await ext.waitState((st) => !st.breakActive, 5000);
  expect(s.nextBreakAt).toBeGreaterThan(Date.now() + 29 * 60_000);
  await ext.waitAudio(audible);
});

const fireIdle = (ext: { sw: import('@playwright/test').Worker }, s: 'locked' | 'active') =>
  ext.sw.evaluate((st) => {
    (chrome.idle.onStateChanged as unknown as { dispatch: (s: string) => void }).dispatch(st);
  }, s);

test('screen lock pauses with a fade and unlock resumes; setting off ignores it', async ({ ext }) => {
  const manifest = JSON.parse(readFileSync(join(DIST, 'manifest.json'), 'utf8'));
  expect(manifest.permissions).toContain('idle');

  await ext.msg({ type: 'select', soundId: 'brown', play: true });
  await ext.waitAudio(audible);
  await fireIdle(ext, 'locked');
  const locked = await ext.waitState((s) => s.screenLocked);
  expect(locked.manual).toBe(false);
  await ext.waitAudio(silent);
  await expect.poll(() => badge(ext)).toEqual({ text: 'II', title: 'FocusMask — Paused — screen locked' });

  await fireIdle(ext, 'active');
  await ext.waitState((s) => !s.screenLocked);
  await ext.waitAudio(audible);

  await ext.msg({ type: 'settings', patch: { pauseOnLock: false } });
  await fireIdle(ext, 'locked');
  await ext.waitState((s) => s.screenLocked);
  await new Promise((r) => setTimeout(r, 1000));
  expect(audible(await ext.audio())).toBe(true);
  await fireIdle(ext, 'active');
  await ext.msg({ type: 'settings', patch: { pauseOnLock: true } });
});

test('sleep timer: counts down in the popup, pauses when it fires, manual pause cancels it', async ({ ext }) => {
  await ext.msg({ type: 'select', soundId: 'pink', play: true });
  await ext.waitAudio(audible);

  const popup = await ext.ctx.newPage();
  await popup.goto(ext.url('popup.html'));
  await popup.getByRole('button', { name: 'Pause after 30 minutes' }).click();
  await expect(popup.getByTestId('sleep-status')).toHaveText(/Pauses in (30:00|29:5\d)/);
  const { state } = await ext.state();
  expect(state.sleepMin).toBe(30);
  const alarm = await ext.sw.evaluate(() => chrome.alarms.get('sleep-timer'));
  expect(alarm?.scheduledTime).toBe(state.sleepEndsAt);

  // Fast-forward: fire it now.
  await ext.sw.evaluate(() => chrome.alarms.create('sleep-timer', { when: Date.now() + 200 }));
  const fired = await ext.waitState((s) => s.manual && s.sleepEndsAt === null);
  expect(fired.sleepMin).toBeNull();
  await ext.waitAudio(silent);
  await expect(popup.getByTestId('sleep-status')).toHaveText('Off');
  await expect(popup.getByTestId('status')).toHaveText(/Paused/);

  // Set again, then pause manually: alarm is cleared.
  await ext.msg({ type: 'play' });
  await ext.msg({ type: 'sleepTimer', minutes: 15 });
  expect(await ext.sw.evaluate(() => chrome.alarms.get('sleep-timer'))).toBeTruthy();
  await popup.getByTestId('toggle').click();
  await ext.waitState((s) => s.manual && s.sleepEndsAt === null);
  expect(await ext.sw.evaluate(() => chrome.alarms.get('sleep-timer'))).toBeFalsy();

  // Choosing a timer while paused also starts playback.
  await ext.msg({ type: 'sleepTimer', minutes: 30 });
  await ext.waitState((s) => !s.manual && !!s.sleepEndsAt);
  await ext.waitAudio(audible);

  // Survives a worker restart.
  const { state: s2 } = await ext.msg({ type: 'sleepTimer', minutes: 60 });
  await restartWorker(ext);
  expect((await ext.state()).state.sleepEndsAt).toBe(s2.sleepEndsAt);
  await popup.close();
});

test('headphone / media keys: session claimed only while no other tab is audible; setting releases it', async ({ ext }) => {
  const claimed = async () => (await ext.audio())?.mediaSession === true;
  await ext.msg({ type: 'play' });
  await ext.waitAudio(audible);
  await expect.poll(claimed).toBe(true);

  // Media key pause/play round-trips through the worker.
  await ext.msg({ type: 'mediaKey', action: 'pause' });
  await ext.waitAudio(silent);
  expect((await ext.state()).state.manual).toBe(true);
  expect(await claimed()).toBe(true); // stays (paused) so the same button resumes
  await ext.msg({ type: 'mediaKey', action: 'play' });
  await ext.waitAudio(audible);

  // Another tab plays → release, and a key press can't resume us over it.
  const tab = await noisyTab(ext.ctx);
  await ext.waitState((s) => s.tabAudible);
  await expect.poll(claimed).toBe(false);
  await ext.msg({ type: 'mediaKey', action: 'play' });
  expect((await ext.state()).state.tabOverride).toBe(false);
  await tab.page.close();
  await ext.waitAudio(audible);
  await expect.poll(claimed).toBe(true);

  // Setting off → released, key ignored.
  await ext.msg({ type: 'settings', patch: { mediaKeys: false } });
  await expect.poll(claimed).toBe(false);
  await ext.msg({ type: 'mediaKey', action: 'pause' });
  expect((await ext.state()).state.manual).toBe(false);
  await ext.msg({ type: 'settings', patch: { mediaKeys: true } });
  await expect.poll(claimed).toBe(true);
});

test('superseded play leaves the media session paused', async ({ ext }) => {
  await ext.msg({ type: 'select', soundId: 'brown', play: true });
  await ext.waitAudio(audible);
  // The worker serializes play/pause, so the race only happens when a play outlives its send
  // timeout. Reproduce it by talking to the offscreen document directly: switching sounds fades
  // for 600 ms, and a pause inside that window supersedes the play.
  await ext.helper.evaluate(() => {
    const session = { enabled: true, title: 'Ocean' };
    void chrome.runtime.sendMessage({ target: 'offscreen', type: 'play', soundId: 'ocean', volume: 0.5, session });
    void chrome.runtime.sendMessage({ target: 'offscreen', type: 'pause' });
  });
  await new Promise((r) => setTimeout(r, 1500));
  const status = await ext.audio();
  expect(status?.playing).toBe(false);
  expect(status?.mediaSessionState).toBe('paused');
});

/** Arm a heads-up: main alarm in `leadMs`, its warning alarm almost immediately. */
async function armWarn(ext: Ext, main: 'break-start' | 'break-end', leadMs = 5200) {
  const warn = main === 'break-start' ? 'break-warn' : 'break-end-warn';
  await ext.sw.evaluate(
    ([m, w, lead]) => {
      chrome.alarms.create(m, { when: Date.now() + lead });
      chrome.alarms.create(w, { when: Date.now() + 200 });
    },
    [main, warn, leadMs] as const,
  );
}

test('break countdown: chime + badge digits, then pause; resume countdown then audible', async ({ ext }) => {
  await ext.msg({ type: 'select', soundId: 'rain', play: true });
  await ext.waitAudio(audible);
  await ext.msg({ type: 'settings', patch: { breakEnabled: true, breakIntervalMin: 30, breakLengthMin: 5 } });
  expect(await ext.sw.evaluate(() => chrome.alarms.get('break-warn'))).toBeTruthy();

  await armWarn(ext, 'break-start');
  await ext.waitState((s) => s.countdown?.kind === 'pause');
  expect((await badge(ext)).text).toMatch(/^[1-5]$/);
  expect((await badge(ext)).title).toMatch(/Break in [1-5]s/);
  expect((await ext.audio())?.lastChime).toBe('pause');
  expect(audible(await ext.audio())).toBe(true); // still playing during the heads-up
  await ext.waitState((s) => s.breakActive && !s.countdown, 10_000);
  await ext.waitAudio(silent);

  await armWarn(ext, 'break-end');
  await ext.waitState((s) => s.countdown?.kind === 'resume');
  expect((await badge(ext)).title).toMatch(/Resuming in [1-5]s/);
  await expect.poll(async () => (await ext.audio())?.lastChime).toBe('resume');
  await ext.waitState((s) => !s.breakActive && !s.countdown, 10_000);
  await ext.waitAudio(audible);
});

test('no countdown or chime when the break would not change what you hear', async ({ ext }) => {
  await ext.msg({ type: 'settings', patch: { breakEnabled: true } });
  await armWarn(ext, 'break-start'); // manually paused
  await ext.waitState((s) => s.breakActive, 10_000);
  const { state } = await ext.state();
  expect(state.countdown).toBeNull();
  expect((await ext.audio())?.lastChime ?? null).toBeNull();
});

test('countdown is cancelled by settings change and by manual pause', async ({ ext }) => {
  await ext.msg({ type: 'play' });
  await ext.waitAudio(audible);
  await ext.msg({ type: 'settings', patch: { breakEnabled: true, breakIntervalMin: 30 } });

  await armWarn(ext, 'break-start');
  await ext.waitState((s) => s.countdown?.kind === 'pause');
  const { state } = await ext.msg({ type: 'settings', patch: { breakIntervalMin: 45 } });
  expect(state.countdown).toBeNull();
  const warn = await ext.sw.evaluate(() => chrome.alarms.get('break-warn'));
  expect(warn?.scheduledTime).toBeGreaterThan(Date.now() + 44 * 60_000);
  await new Promise((r) => setTimeout(r, 7000));
  expect((await ext.state()).state.breakActive).toBe(false);
  expect(audible(await ext.audio())).toBe(true);
  expect((await badge(ext)).text).toBe('ON');

  await armWarn(ext, 'break-start');
  await ext.waitState((s) => s.countdown?.kind === 'pause');
  const paused = await ext.msg({ type: 'pause' });
  expect(paused.state.countdown).toBeNull();
});

test('stale countdown is cleared after a worker restart', async ({ ext }) => {
  await ext.msg({ type: 'play' });
  await ext.waitAudio(audible);
  await ext.msg({ type: 'settings', patch: { breakEnabled: true } });
  await armWarn(ext, 'break-start', 3000);
  await ext.waitState((s) => s.countdown?.kind === 'pause');
  // Kill the worker before the transition so neither the ticker nor the alarm handler runs,
  // and drop the main alarm so the restarted worker sees only the stale countdown.
  await ext.sw.evaluate(() => chrome.alarms.clear('break-start'));
  const cdp = await ext.ctx.newCDPSession(ext.helper);
  const { targetInfos } = await cdp.send('Target.getTargets');
  const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(ext.id))!;
  await cdp.send('Target.closeTarget', { targetId: sw.targetId });
  await cdp.detach();
  await new Promise((r) => setTimeout(r, 3500));
  const { state } = await ext.state();
  expect(state.countdown).toBeNull();
  expect(state.breakActive).toBe(false); // dropped, not replayed late
  expect(state.nextBreakAt).toBeGreaterThan(Date.now()); // rescheduled by reconcile
  expect((await badge(ext)).text).not.toMatch(/^[1-5]$/);
});

test('restart break timer resets the next break to a full interval', async ({ ext }) => {
  await ext.msg({ type: 'settings', patch: { breakEnabled: true, breakIntervalMin: 30 } });
  await ext.sw.evaluate(() => chrome.alarms.create('break-start', { when: Date.now() + 60_000 }));
  const { state } = await ext.msg({ type: 'restartBreakTimer' });
  expect(state.nextBreakAt).toBeGreaterThan(Date.now() + 29 * 60_000);
  const alarm = await ext.sw.evaluate(() => chrome.alarms.get('break-start'));
  expect(alarm?.scheduledTime).toBe(state.nextBreakAt);
});

test('a break still starts on time when its main alarm is late and the countdown was cleared', async ({ ext }) => {
  // Packed builds clamp alarms to ≥30 s apart, so break-start can fire ~25 s after break-warn.
  // Simulate that by dropping the main alarm once the countdown is running.
  await ext.msg({ type: 'select', soundId: 'brown', play: true });
  await ext.waitAudio(audible);
  await ext.msg({ type: 'settings', patch: { breakEnabled: true } });
  await armWarn(ext, 'break-start');
  await ext.waitState((s) => s.countdown?.kind === 'pause');
  await ext.sw.evaluate(() => chrome.alarms.clear('break-start'));
  // Re-selecting the playing sound must not cancel the pending break.
  const { state } = await ext.msg({ type: 'select', soundId: 'brown', play: true });
  expect(state.countdown?.kind).toBe('pause');
  await ext.waitState((s) => s.breakActive, 8000);

  // Resume side: manually paused during the break → no countdown, but the break still ends on time.
  await ext.msg({ type: 'pause' });
  await armWarn(ext, 'break-end');
  await expect.poll(() => ext.sw.evaluate(() => chrome.alarms.get('break-end-warn'))).toBeUndefined(); // fired
  expect((await ext.state()).state.countdown).toBeNull();
  await ext.sw.evaluate(() => chrome.alarms.clear('break-end'));
  await ext.waitState((s) => !s.breakActive, 8000);
});
