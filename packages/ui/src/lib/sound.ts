// SPDX-License-Identifier: GPL-3.0-or-later
const MUTE_STORAGE_KEY = 'dkg-mini-muted';

let audioCtx: AudioContext | null = null;
let mutedState =
  typeof window !== 'undefined' && window.localStorage.getItem(MUTE_STORAGE_KEY) === 'true';
let alarmLoopTimer: ReturnType<typeof setInterval> | null = null;
let unlockBound = false;

function ensureCtx(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!audioCtx) {
    audioCtx = new AudioCtx();
  }
  return audioCtx;
}

export function bindAudioUnlock(): void {
  if (unlockBound || typeof window === 'undefined') return;
  unlockBound = true;
  const unlock = () => {
    const ctx = ensureCtx();
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
  };
  window.addEventListener('pointerdown', unlock, { passive: true });
  window.addEventListener('keydown', unlock, { passive: true });
}

if (typeof window !== 'undefined') {
  bindAudioUnlock();
}

function getContext(allowEvenIfFocus = false): AudioContext | null {
  if ((mutedState && !allowEvenIfFocus) || typeof window === 'undefined') return null;
  if (mutedState) return null;
  const ctx = ensureCtx();
  if (!ctx) return null;
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
  return ctx;
}

function scheduleTone(
  ctx: AudioContext,
  freq: number,
  durationSec: number,
  type: OscillatorType = 'sine',
  gainPeak = 0.06,
  delaySec = 0,
  slideToFreq?: number,
): void {
  const now = ctx.currentTime + delaySec;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);
  if (slideToFreq) {
    osc.frequency.exponentialRampToValueAtTime(slideToFreq, now + durationSec);
  }

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);

  osc.start(now);
  osc.stop(now + durationSec + 0.025);
}

function playTone(
  freq: number,
  durationSec: number,
  type: OscillatorType = 'sine',
  gainPeak = 0.06,
  delaySec = 0,
  slideToFreq?: number,
): void {
  const ctx = getContext();
  if (!ctx) return;

  if (ctx.state === 'suspended') {
    void ctx
      .resume()
      .then(() => {
        scheduleTone(ctx, freq, durationSec, type, gainPeak, delaySec, slideToFreq);
      })
      .catch(() => {});
    return;
  }

  scheduleTone(ctx, freq, durationSec, type, gainPeak, delaySec, slideToFreq);
}

export function isSoundMuted(): boolean {
  return mutedState;
}

export function setSoundMuted(muted: boolean): void {
  mutedState = muted;
  if (muted) {
    stopReminderAlarmLoop();
  }
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(MUTE_STORAGE_KEY, String(muted));
  }
}

export function playOpenChime(): void {
  playTone(523.25, 0.11, 'sine', 0.045, 0, 659.25);
  playTone(783.99, 0.15, 'triangle', 0.04, 0.055);
}

export function playCloseChime(): void {
  playTone(622.25, 0.11, 'sine', 0.036, 0, 440);
}

export function playClickTick(): void {
  playTone(740, 0.045, 'triangle', 0.024, 0, 880);
}

export function playSendChime(): void {
  playTone(587.33, 0.09, 'triangle', 0.045, 0, 783.99);
  playTone(987.77, 0.14, 'sine', 0.04, 0.06);
}

export function playSuccessChime(): void {
  playTone(523.25, 0.1, 'sine', 0.05, 0);
  playTone(659.25, 0.1, 'sine', 0.05, 0.07);
  playTone(1046.5, 0.2, 'triangle', 0.055, 0.14);
}

export function playAlertChime(): void {
  playTone(880, 0.18, 'sine', 0.16, 0);
  playTone(1174.66, 0.24, 'triangle', 0.15, 0.14);
}

/**
 * Pleasant, unmistakable melodic double-bell alarm for due reminders.
 */
export function playReminderAlarm(): void {
  playTone(1046.5, 0.18, 'sine', 0.18, 0);      // C6
  playTone(1318.51, 0.18, 'sine', 0.18, 0.14);  // E6
  playTone(1567.98, 0.24, 'triangle', 0.16, 0.28); // G6
  playTone(2093.0, 0.34, 'sine', 0.15, 0.44);   // C7

  // Second gentle echo phrase
  playTone(1567.98, 0.16, 'sine', 0.14, 0.88);
  playTone(2093.0, 0.36, 'triangle', 0.15, 1.04);
}

export function startReminderAlarmLoop(): void {
  if (mutedState) return;
  playReminderAlarm();
  if (alarmLoopTimer) return;
  alarmLoopTimer = setInterval(() => {
    if (mutedState) {
      stopReminderAlarmLoop();
      return;
    }
    playReminderAlarm();
  }, 4500);
}

export function stopReminderAlarmLoop(): void {
  if (alarmLoopTimer) {
    clearInterval(alarmLoopTimer);
    alarmLoopTimer = null;
  }
}

export function playErrorChime(): void {
  playTone(311.13, 0.12, 'triangle', 0.06, 0, 246.94);
  playTone(233.08, 0.16, 'triangle', 0.055, 0.11);
}
