// Voice conversation. Nothing here runs until start() is called from a button press.
const Recognition = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
export const recognitionAvailable = !!Recognition;

export function createVoice({ onState, onHeard, onSpeak = () => {} }) {
  let active = false, stream = null, rec = null, ctx = null, raf = 0, speaking = false, session = 0;

  function stop(reason = 'Microphone off') {
    session++; active = false; speaking = false;
    cancelAnimationFrame(raf);
    if (rec) { rec.onend = rec.onresult = rec.onerror = null; rec.abort(); rec = null; }
    stream?.getTracks().forEach(t => t.stop()); stream = null;
    ctx?.close(); ctx = null;
    globalThis.speechSynthesis?.cancel();
    onSpeak(false);
    onState({ active: false, level: 0, note: reason });
  }

  function listen() {
    if (!active || speaking || !rec) return;
    try { rec.start(); } catch { /* already started */ }
  }

  // transcribe = true only after the owner approved sending audio to Apple.
  async function start(transcribe) {
    stop(); const mine = ++session;
    active = true;
    onState({ active: true, level: 0, note: 'Requesting microphone…' });
    try {
      if (transcribe && Recognition) {
        rec = new Recognition();
        rec.lang = 'en-GB'; rec.interimResults = false; rec.continuous = false;
        rec.onresult = (e) => onHeard(e.results[e.results.length - 1][0].transcript);
        rec.onerror = (e) => { if (!['no-speech', 'aborted'].includes(e.error)) stop(`Speech recognition failed: ${e.error}`); };
        rec.onend = () => setTimeout(listen, 300);
        listen();
        onState({ active: true, level: 0, note: 'LISTENING (Apple speech recognition)', mode: 'listen' });
      } else {
        // Local microphone test only: level meter, nothing recorded or sent.
        const s = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (mine !== session) { s.getTracks().forEach(t => t.stop()); return; }
        stream = s; ctx = new AudioContext(); ctx.resume();
        const an = ctx.createAnalyser(); ctx.createMediaStreamSource(s).connect(an);
        const buf = new Uint8Array(an.fftSize);
        const tick = () => {
          an.getByteTimeDomainData(buf);
          const level = Math.min(1, Math.max(...buf.map(v => Math.abs(v - 128))) / 64);
          onState({ active: true, level, note: 'MIC LIVE: level test only, no transcription', mode: 'test' });
          raf = requestAnimationFrame(tick);
        };
        tick();
      }
    } catch (err) { if (mine === session) stop(`Microphone unavailable: ${err.message}`); }
  }

  globalThis.speechSynthesis?.getVoices();   // iOS loads the voice list lazily

  // iOS only lets a page speak if speech first starts inside a tap. Call this from the tap.
  function prime() {
    const synth = globalThis.speechSynthesis;
    if (synth && !synth.speaking) synth.speak(new SpeechSynthesisUtterance(''));
  }

  // On-device British voices, the usual male ones first.
  function voices() {
    const rank = (v) => /daniel|arthur/i.test(v.name) ? 0 : 1;
    return (globalThis.speechSynthesis?.getVoices() || []).filter(v => v.localService && v.lang.replace('_', '-') === 'en-GB').sort((a, b) => rank(a) - rank(b));
  }

  // Speaks only with a voice that reports itself as on-device.
  function say(text, chosen) {
    const synth = globalThis.speechSynthesis;
    const local = voices();
    if (!local.length) return;
    const u = new SpeechSynthesisUtterance(text.replace(/•/g, ''));
    u.voice = local.find(v => v.voiceURI === chosen) || local[0];
    u.lang = 'en-GB'; u.rate = 0.95;
    speaking = true; rec?.abort();
    u.onend = u.onerror = () => { speaking = false; onSpeak(false); listen(); };
    onSpeak(true);
    synth.cancel(); synth.speak(u);
  }

  return { start, stop, say, prime, voices, get active() { return active; } };
}
