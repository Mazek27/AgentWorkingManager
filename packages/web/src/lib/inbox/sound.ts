/**
 * A short WebAudio beep (880 Hz sine, 150 ms, quiet), no audio asset. Browsers only allow audio after a user
 * gesture, so `primeAudio()` is called from a click (settings); `beep()` silently does nothing until then.
 */
let ctx: AudioContext | null = null;

/** Creates / resumes the AudioContext; call it from a click handler. */
export function primeAudio(): void {
  try {
    const Ctor =
      globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    ctx ??= new Ctor();
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
  } catch {
    ctx = null;
  }
}

export function beep(): void {
  try {
    if (!ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.1, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.15);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.16);
  } catch {
    // audio is best effort
  }
}
