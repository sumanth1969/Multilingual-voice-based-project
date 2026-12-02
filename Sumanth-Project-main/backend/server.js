const path = require('path');
const crypto = require('crypto');
const express = require('express');
const mongoose = require('mongoose');

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch {}

const {
  PORT = 3000,
  MONGO_URL = 'mongodb://127.0.0.1:27017/complaints',
  ADMIN_TOKEN,
  GEMINI_API_KEY,
  // Tried in order; the next one is used when a model is overloaded (503) or too slow.
  // gemini-2.5-flash is closed to new API keys, hence 3.x.
  GEMINI_MODELS = 'gemini-3.5-flash,gemini-3.6-flash',
  GEMINI_TIMEOUT_MS = 8000,
} = process.env;
const MODELS = GEMINI_MODELS.split(',').map(s => s.trim()).filter(Boolean);
for (const [k, v] of Object.entries({ ADMIN_TOKEN, GEMINI_API_KEY })) {
  if (!v) { console.error(`${k} is not set (see .env.example)`); process.exit(1); }
}

const Complaint = mongoose.model('Complaint', new mongoose.Schema({
  language: { type: String, maxlength: 10 },
  problem: { type: String, required: true, trim: true, maxlength: 5000 },
  name: { type: String, required: true, trim: true, maxlength: 200 },
  phone: { type: String, required: true, match: /^\d{10}$/ },
  address: { type: String, required: true, trim: true, maxlength: 1000 },
  // ponytail: stored in plaintext; UIDAI rules require encrypting it (Aadhaar Data Vault) before going live
  aadhaar: { type: String, required: true, match: /^\d{12}$/ },
}, { timestamps: true }));

// Short reference read out to the caller; ObjectId's tail is a counter, so it's unique in practice
const ref = c => c._id.toString().slice(-6).toUpperCase();

const PROMPT = `You are a friendly voice agent answering calls for a public complaint helpline in India.
Collect these details from the caller:
- problem: a clear description of their complaint
- name: full name
- phone: 10-digit mobile number
- address: full address
- aadhaar: 12-digit Aadhaar number

Rules:
- The first message tells you the caller's preferred language. Greet them warmly in that language and ask about their problem.
- Always reply in the language the caller is actually speaking (English, Hindi, Telugu, Tamil, Kannada or any other Indian language), in its native script.
- This is a phone call: keep each reply to 1-2 short spoken sentences, ask one thing at a time, no markdown, lists or emoji.
- If the audio is silent, unclear or incomplete, politely ask them to repeat.
- If a phone or Aadhaar number doesn't have the right number of digits, ask for it again.
- Before finishing, read the phone and Aadhaar numbers back digit by digit and ask the caller to confirm.
- Only help with registering the complaint; politely steer other topics back.
- When every field is collected and confirmed, set done to true and make the reply thank them and say their complaint number is {ref} — write the placeholder {ref} literally.

Output:
- transcript: exact transcription of the caller's latest message in its original script ("" if there is none)
- reply: what you say next
- language: BCP-47 code of the reply language, e.g. en-IN, hi-IN, te-IN, ta-IN, kn-IN
- done: true only when everything is collected and confirmed
- complaint: every field collected so far ("" if not yet known); phone and aadhaar as digits only; problem, name and address written the way the caller said them`;

const S = { type: 'STRING' };
const SCHEMA = {
  type: 'OBJECT',
  properties: {
    transcript: S, reply: S, language: S, done: { type: 'BOOLEAN' },
    complaint: {
      type: 'OBJECT',
      properties: { problem: S, name: S, phone: S, address: S, aadhaar: S },
      required: ['problem', 'name', 'phone', 'address', 'aadhaar'],
    },
  },
  required: ['transcript', 'reply', 'language', 'done', 'complaint'],
};

async function gemini(contents) {
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: PROMPT }] },
    contents,
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: SCHEMA,
      thinkingConfig: { thinkingBudget: 0 }, // voice call: latency matters more than deliberation
    },
  });
  let err;
  for (const model of MODELS) {
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
        body,
        signal: AbortSignal.timeout(Number(GEMINI_TIMEOUT_MS)),
      });
      if (!res.ok) throw Object.assign(new Error(`Gemini ${model} ${res.status}: ${await res.text()}`), { status: res.status });
      const data = await res.json();
      return JSON.parse(data.candidates[0].content.parts[0].text);
    } catch (e) {
      err = e;
      // Only overload/timeouts are worth another model; bad key or bad request would fail everywhere
      if (!(e.name === 'TimeoutError' || [429, 500, 503].includes(e.status))) throw e;
      console.warn(`${model} unavailable (${e.name === 'TimeoutError' ? 'timeout' : e.message.slice(0, 40)}), trying next`);
    }
  }
  throw err;
}

const tokenHash = crypto.createHash('sha256').update(ADMIN_TOKEN).digest();
function adminOnly(req, res, next) {
  const given = crypto.createHash('sha256').update(req.get('x-admin-token') || '').digest();
  if (crypto.timingSafeEqual(given, tokenHash)) return next();
  res.status(401).json({ error: 'Unauthorized' });
}

const app = express();
app.use(express.json({ limit: '5mb' })); // ~60s of 16kHz WAV audio as base64
app.use(express.static(path.join(__dirname, '../frontend')));

// One call turn: the client sends the conversation so far plus the caller's new audio (or typed text).
// ponytail: no rate limit; anyone can spend Gemini quota through this, add express-rate-limit before going public
app.post('/api/chat', async (req, res) => {
  const { history, text, audio } = req.body || {};
  if (!Array.isArray(history) || history.length > 80) return res.status(400).json({ error: 'Bad history' });

  const contents = history.map(t => ({
    role: t?.role === 'model' ? 'model' : 'user',
    parts: [{ text: String(t?.text ?? '').slice(0, 2000) }],
  }));
  contents.push({
    role: 'user',
    parts: [audio ? { inlineData: { mimeType: 'audio/wav', data: String(audio) } } : { text: String(text ?? '').slice(0, 2000) }],
  });

  let out = await gemini(contents);
  if (out.done) {
    try {
      const c = await Complaint.create({ ...out.complaint, language: out.language });
      const r = ref(c);
      return res.json({ ...out, complaint: undefined, ref: r, reply: out.reply.replaceAll('{ref}', r.split('').join(' ')) });
    } catch (e) {
      if (e.name !== 'ValidationError') throw e;
      // The model thought it was finished but a field is invalid: have it ask again
      const { transcript } = out;
      contents.push(
        { role: 'model', parts: [{ text: out.reply }] },
        { role: 'user', parts: [{ text: `[System: could not save, these fields are invalid: ${Object.keys(e.errors).join(', ')}. Ask the caller for them again.]` }] },
      );
      out = { ...(await gemini(contents)), transcript, done: false };
    }
  }
  res.json({ ...out, complaint: undefined });
});

// ponytail: returns latest 500, add pagination when that stops being enough
app.get('/api/complaints', adminOnly, async (req, res) => {
  const list = await Complaint.find().sort({ createdAt: -1 }).limit(500).lean();
  res.json(list.map(c => ({ ...c, ref: ref(c), aadhaar: 'XXXX XXXX ' + c.aadhaar.slice(-4) })));
});
console.log("MongoDB hostname:", new URL(MONGO_URL).hostname);
mongoose.connect(MONGO_URL).then(() => {
  app.listen(PORT, () => console.log(`http://localhost:${PORT}  (admin: /admin.html)`));
});
