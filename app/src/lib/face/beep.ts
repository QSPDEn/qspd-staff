/** Short beep (no file needed). Browsers allow it after the user has clicked on the page. */
export function beep(freq = 880, ms = 140) {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    const ctx = new Ctx()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.frequency.value = freq
    gain.gain.value = 0.15
    osc.connect(gain).connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + ms / 1000)
    osc.onended = () => { ctx.close().catch(() => undefined) }
  } catch { /* no audio: the green ring and text still show */ }
}
