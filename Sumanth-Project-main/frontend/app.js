const $ = id => document.getElementById(id);

// Calibration knobs: raise SILENCE_RMS if background noise keeps the mic "hearing" speech
const SILENCE_RMS = 0.015;
const SILENCE_MS = 1500; // pause that ends the caller's turn
const MAX_MS = 45000;    // hard cap on one turn
const RATE = 16000;      // speech doesn't need more; keeps uploads small

let lang, history, active = false, busy = false;
let stream, ctx, chunks, recording = false, heard, lastLoud, startedAt;

function log(text, who) {
  const p = document.createElement('p');
  p.className = who;
  p.textContent = text;
  $('log').append(p);
  p.scrollIntoView({ block: 'end' });
}

const status = s => $('status').textContent = s;

function speak(text) {
  speechSynthesis.cancel();
  return new Promise(done => {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang;
    u.onend = u.onerror = done;
    speechSynthesis.speak(u);
  });
}

async function openMic() {
  stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  ctx = new AudioContext();
  // ponytail: ScriptProcessor is deprecated but works in every browser; move to AudioWorklet if one drops it
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  proc.onaudioprocess = e => {
    if (!recording) return;
    const d = new Float32Array(e.inputBuffer.getChannelData(0));
    chunks.push(d);
    const rms = Math.sqrt(d.reduce((s, x) => s + x * x, 0) / d.length);
    const now = Date.now();
    if (rms > SILENCE_RMS) { heard = true; lastLoud = now; }
    if ((heard && now - lastLoud > SILENCE_MS) || now - startedAt > MAX_MS) stopAndSend();
  };
  ctx.createMediaStreamSource(stream).connect(proc);
  proc.connect(ctx.destination); // outputs silence; needed for onaudioprocess to fire
}

function record() {
  if (!ctx || !active) return;
  chunks = [];
  heard = false;
  startedAt = Date.now();
  recording = true;
  status('🎙️ Listening…');
}

async function stopAndSend() {
  if (!recording) return;
  recording = false;
  send({ audio: await toBase64(wav(chunks, ctx.sampleRate)) });
}

// Mono 16-bit PCM WAV, downsampled to RATE by averaging
function wav(chunks, inRate) {
  const k = Math.max(1, Math.round(inRate / RATE));
  const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.length; }
  const n = Math.floor(all.length / k);
  const v = new DataView(new ArrayBuffer(44 + n * 2));
  const str = (at, s) => [...s].forEach((ch, i) => v.setUint8(at + i, ch.charCodeAt(0)));
  const rate = Math.round(inRate / k);
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < k; j++) s += all[i * k + j];
    v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s / k)) * 0x7fff, true);
  }
  return v.buffer;
}

const toBase64 = buf => new Promise(done => {
  const f = new FileReader();
  f.onload = () => done(f.result.split(',')[1]);
  f.readAsDataURL(new Blob([buf]));
});

async function send(payload) {
  busy = true;
  status('Thinking…');
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ history, ...payload }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const r = await res.json();
    if (!active) return;
    if (payload.audio && r.transcript) log(r.transcript, 'user');
    history.push({ role: 'user', text: payload.text || r.transcript || '[inaudible]' }, { role: 'model', text: r.reply });
    lang = r.language || lang;
    log(r.reply, 'ai');
    status('');
    await speak(r.reply);
    if (r.done) return hangUp();
  } catch (e) {
    console.error(e);
    log('Connection problem. Please try again.', 'note');
  } finally {
    busy = false;
  }
  record();
}

function hangUp() {
  active = false;
  recording = false;
  speechSynthesis.cancel();
  stream?.getTracks().forEach(t => t.stop());
  ctx?.close();
  ctx = null;
  status('Call ended');
  $('reply').hidden = true;
  $('start').hidden = false;
}

$('open').onclick = () => {
  const guess = [...$('lang').options].find(o => o.value.startsWith(navigator.language.slice(0, 2)));
  if (guess) $('lang').value = guess.value;
  $('log').replaceChildren();
  status('');
  $('start').hidden = false;
  $('reply').hidden = true;
  $('call').showModal();
};

$('start').onclick = async () => {
  const opt = $('lang').selectedOptions[0];
  lang = opt.value;
  history = [];
  active = true;
  $('log').replaceChildren();
  $('start').hidden = true;
  $('reply').hidden = false;
  try {
    await openMic();
  } catch {
    log('Microphone not available. Please type your answers.', 'note');
  }
  send({ text: `[Call connected. Caller's preferred language: ${opt.text} (${lang})]` });
};

$('reply').onsubmit = e => {
  e.preventDefault();
  const text = $('text').value.trim();
  if (!text || busy || !active) return;
  recording = false;
  speechSynthesis.cancel();
  log(text, 'user');
  $('text').value = '';
  send({ text });
};
$('mic').onclick = () => recording ? stopAndSend() : !busy && record();
$('end').onclick = () => $('call').close();
$('call').onclose = hangUp;
