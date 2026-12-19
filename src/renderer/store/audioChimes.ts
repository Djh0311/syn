export type ChimeKind = "complete" | "attention";
export function createChimeGate(play: (kind: ChimeKind) => void, now = Date.now) {
  const last = new Map<string,number>();
  return (key:string, kind:ChimeKind, enabled:boolean, viewing:boolean, visible:boolean, focused:boolean) => {
    if (!enabled || (viewing && visible && focused)) return false;
    const at = now();
    if (at - (last.get(key) ?? -Infinity) < 15000) return false;
    last.set(key, at);
    for (const [id,time] of last) if (at-time >= 15000 && id !== key) last.delete(id);
    try { play(kind); } catch { /* Audio is optional. */ }
    return true;
  };
}
let context: AudioContext | undefined;
export function playChime(kind: ChimeKind) {
  try {
    if (typeof AudioContext === "undefined") return;
    context ??= new AudioContext();
    const ctx = context;
    void ctx.resume().then(() => {
      for (let i=0;i<(kind === "complete" ? 1 : 2);i++) {
        const oscillator = ctx.createOscillator(), gain = ctx.createGain(), at = ctx.currentTime + i*0.16;
        oscillator.frequency.value = kind === "complete" ? 660 : 520;
        gain.gain.setValueAtTime(0,at);
        gain.gain.linearRampToValueAtTime(0.035,at+0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001,at+0.12);
        oscillator.connect(gain); gain.connect(ctx.destination);
        oscillator.start(at); oscillator.stop(at+0.13);
        oscillator.onended=()=>{oscillator.disconnect();gain.disconnect();};
      }
    }).catch(()=>{});
  } catch { /* Unsupported or blocked audio silently degrades. */ }
}
