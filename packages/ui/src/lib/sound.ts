const MUTE_STORAGE_KEY = 'dkg-mini-muted';

let audioCtx: AudioContext | null = null;
let mutedState =
  typeof window !== 'undefined' && window.localStorage.getItem(MUTE_STORAGE_KEY) === 'true';

function getContext(): AudioContext | null {
  if (mutedState || typeof window === 'undefined') return null;
  const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!audioCtx) {
    audioCtx = new AudioCtx();
  }
  if (audioCtx.state === 'suspended') {
    void audioCtx.resume();
  }
  return audioCtx;
}

function playTone(
  freq: number,
  durationSec: number,
  type: OscillatorType = 'sine',
  gainPeak = 0.045,
  delaySec = 0,
  slideToFreq?: number,
): void {
  const ctx = getContext();
  if (!ctx) return;

  const now = ctx.currentTime + delaySec;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);
  if (slideToFreq) {
    osc.frequency.exponentialRampToValueAtTime(slideToFreq, now + durationSec);
  }

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.014);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);

  osc.start(now);
  osc.stop(now + durationSec + 0.02);
}

export function isSoundMuted(): boolean {
  return mutedState;
}

export function setSoundMuted(muted: boolean): void {
  mutedState = muted;
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(MUTE_STORAGE_KEY, String(muted));
  }
}

export function playOpenChime(): void {
  playTone(523.25, 0.11, 'sine', 0.04, 0, 659.25);
  playTone(783.99, 0.15, 'triangle', 0.035, 0.055);
}

export function playCloseChime(): void {
  playTone(622.25, 0.11, 'sine', 0.032, 0, 440);
}

export function playClickTick(): void {
  playTone(740, 0.045, 'triangle', 0.022, 0, 880);
}

export function playSendChime(): void {
  playTone(587.33, 0.09, 'triangle', 0.04, 0, 783.99);
  playTone(987.77, 0.14, 'sine', 0.035, 0.06);
}

export function playSuccessChime(): void {
  playTone(523.25, 0.1, 'sine', 0.04, 0);
  playTone(659.25, 0.1, 'sine', 0.04, 0.07);
  playTone(1046.5, 0.2, 'triangle', 0.045, 0.14);
}

export function playAlertChime(): void {
  playTone(880, 0.16, 'sine', 0.05, 0);
  playTone(1174.66, 0.22, 'triangle', 0.045, 0.14);
}

export function playErrorChime(): void {
  playTone(311.13, 0.12, 'triangle', 0.045, 0, 246.94);
  playTone(233.08, 0.16, 'triangle', 0.04, 0.11);
}
