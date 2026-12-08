// ============================================================
//  صدانگار — تبدیل گفتار به نوشتار (Cloudflare Worker)
//  تنظیمات لازم در داشبورد کلودفلر:
//    Secret  APP_PASSWORD   → رمز ورود به برنامه
//    Secret  GROQ_API_KEY   → (اختیاری) کلید Groq، موتور اصلی
//    Binding AI             → Workers AI (موتور پشتیبان)
//    Binding DB             → دیتابیس D1 برای ذخیره پروژه‌ها
// ============================================================

const CFG = {
  groqStt: 'whisper-large-v3',
  cfStt: '@cf/openai/whisper-large-v3-turbo',
  groqChats: ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile'],
  cfChats: ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/openai/gpt-oss-120b'],
  cfNeuronsPerMin: 46.63,
};


const SYS = {
  fix: `You are an expert Persian (Farsi) editor who corrects the raw output of a speech-to-text engine.
The engine often writes a word the way it SOUNDS, or mishears it as a similar-sounding word. Make the text read as the speaker meant it:
- Homophone letters: س/ص/ث، ز/ذ/ض/ظ، ت/ط، ه/ح، ا/ع، غ/ق (سادره → صادره، احتراما → احتراماً، بدلان → بطلان).
- Missing or extra silent final «ه» (به خواست اعلام → به خواسته اعلام، قطع زمین → قطعه زمین).
- A word that makes no sense in context: replace it with the similar-sounding word that fits (آستان کروان → استان کرمان، استرس سمن → استرداد زمین). Use the surrounding sentence and the topic (letters, legal, business, everyday speech) to decide.
- Words wrongly split or merged and half-spaces/ZWNJ (میرساند → می‌رساند، تجدید نظر → تجدیدنظر، کتاب ها → کتاب‌ها); an accidentally repeated word (زمین زمین → زمین).
- Arabic ي/ك → ی/ک, standard tanvin (احتراماً، ضمناً), simple punctuation.
Do NOT rephrase, reorder, add new ideas, remove content or summarize. Keep the speaker's own words and tone, including colloquial words.
Keep every line break. Keep English words in Latin letters.
Keep numbers as written, in Persian digits (۰-۹), with no spaces, dots, commas or dashes between digits.
Return ONLY the corrected text, with no quotes, tags or commentary.`,
  formal: `You convert spoken, colloquial Persian into formal written Persian suitable for official letters (نثر رسمی اداری).
Examples: «میخوام» → «خواهشمند است» or «درخواست دارم»، «بهش گفتم» → «به ایشان اعلام شد».
Keep every fact, name, number, date and request. Do not invent anything. Keep paragraph breaks.
Write all numbers in Persian digits (۰-۹) with no spaces or dashes between digits.
Return ONLY the rewritten text, with no title, quotes or commentary.`,
  chat: `You are the editing assistant inside «صدانگار», a Persian dictation app. Always reply in Persian.
You receive the CURRENT TEXT of one note and the user's request. Requests are usually corrections
(«کرمان رو کرمانشاه کن»، «اسم شرکت رو درست بنویس»، «جمله دوم رو رسمی کن») or questions about the text.
Apply exactly what was asked and keep everything else unchanged, including line breaks.
Numbers must be Persian digits (۰-۹) with no spaces or dashes between digits.
Answer with ONE JSON object and nothing else:
{"reply": "<short Persian message saying what you changed, or the answer>", "text": "<the FULL revised text, or null if nothing changed>"}`,
};

// ---------------- helpers ----------------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const today = () => new Date().toISOString().slice(0, 10);

function b64(buf) {
  const u = new Uint8Array(buf); let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function wavSeconds(buf) {
  try {
    const v = new DataView(buf);
    const sr = v.getUint32(24, true), align = v.getUint16(32, true);
    return Math.max(0, (buf.byteLength - 44) / (sr * align));
  } catch (e) { return 0; }
}
function llmText(r) {
  if (!r) return '';
  if (typeof r === 'string') return r;
  if (typeof r.response === 'string') return r.response;
  if (r.response && typeof r.response === 'object') return JSON.stringify(r.response);
  const c = r.choices && r.choices[0];
  if (c && c.message && typeof c.message.content === 'string') return c.message.content;
  if (typeof r.output_text === 'string') return r.output_text;
  if (Array.isArray(r.output)) {
    for (const o of r.output) {
      if (o.type === 'message' && Array.isArray(o.content)) {
        const t = o.content.map(x => x.text || '').join('');
        if (t) return t;
      }
    }
  }
  return '';
}
const HALLU = /^(?:[\s.،,!\[\(]*)(?:موسیقی[\])\s.]*|زیرنویس[^\n]*|subtitles? by[^\n]*|thanks? for watching[^\n]*|ممنون که (?:تماشا|دیدن)[^\n]*|amara\.org[^\n]*|\.+)$/i;
function cleanStt(text, prompt) {
  let t = String(text || '').trim();
  if (prompt && t.includes(prompt)) t = t.split(prompt).join('').trim();
  for (const bit of ['۴۷۳۸۲۹۱۶', '۰۹۱۲۶۵۸۳۰۴۷', '47382916', '09126583047']) if (t.includes(bit)) t = t.split(bit).join('').replace(/(شماره|تلفن|Number|phone)\s*[،,.]?\s*(?=[،,.]|$)/gi, '').trim();
  t = t.replace(/^[\s.،,]+/, '');
  t = t.replace(/(?:^|\s)(\S+)(?:\s+\1){2,}(?=\s|$)/g, ' $1').replace(/[\[(]\s*موسیقی\s*[\])]/g, '').trim();
  if (HALLU.test(t)) return '';
  return t;
}

// ---------------- database ----------------
let ready = false;
async function db(env) {
  if (!env.DB) throw new HttpError(500, 'دیتابیس D1 با نام DB به ورکر وصل نشده است');
  if (!ready) {
    await env.DB.batch([
      env.DB.prepare('CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)'),
    ]);
    ready = true;
  }
  return env.DB;
}
async function kvGet(env, k, def) {
  const r = await (await db(env)).prepare('SELECT v FROM kv WHERE k=?1').bind(k).first();
  if (!r) return def;
  try { return JSON.parse(r.v); } catch (e) { return def; }
}
async function kvSet(env, k, v) {
  await (await db(env)).prepare('INSERT INTO kv (k,v) VALUES (?1,?2) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind(k, JSON.stringify(v)).run();
}
async function addUsage(env, patch) {
  try {
    const k = 'usage:' + today();
    const u = await kvGet(env, k, {});
    for (const [key, val] of Object.entries(patch)) u[key] = (u[key] || 0) + val;
    await kvSet(env, k, u);
  } catch (e) { /* usage is best-effort */ }
}

// ---------------- speech to text ----------------
async function transcribe(req, env, ctx) {
  const url = new URL(req.url);
  const mode = ['fa', 'en', 'mix'].includes(url.searchParams.get('mode')) ? url.searchParams.get('mode') : 'fa';
  const extra = (url.searchParams.get('prompt') || '').slice(0, 300);
  const buf = await req.arrayBuffer();
  if (buf.byteLength < 2000) return json({ text: '', engine: 'none' });
  if (buf.byteLength > 24 * 1024 * 1024) throw new HttpError(413, 'فایل صوتی بیش از حد بزرگ است');
  const secs = wavSeconds(buf);
  const lang = mode === 'mix' ? null : mode;
  // Only the user's own dictionary words are sent as a prompt: a generic prompt makes Whisper echo it back.
  // A short style sample teaches Whisper to write numbers as joined digits. It is stripped if echoed back.
  const style = mode === 'en' ? 'Number 47382916, phone 09126583047.' : 'شماره ۴۷۳۸۲۹۱۶، تلفن ۰۹۱۲۶۵۸۳۰۴۷.';
  const prompt = (style + (extra.trim() ? ' ' + extra.trim() : '')).slice(0, 300);
  let text = null, engine = '', note = '';

  if (env.GROQ_API_KEY) {
    try {
      const fd = new FormData();
      fd.append('file', new Blob([buf], { type: 'audio/wav' }), 'audio.wav');
      fd.append('model', CFG.groqStt);
      if (lang) fd.append('language', lang);
      if (prompt) fd.append('prompt', prompt);
      fd.append('response_format', 'json');
      fd.append('temperature', '0');
      const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST', headers: { Authorization: 'Bearer ' + env.GROQ_API_KEY }, body: fd,
      });
      if (r.ok) { const j = await r.json(); text = j.text || ''; engine = 'groq'; }
      else note = 'groq ' + r.status;
    } catch (e) { note = 'groq ' + e.message; }
  }
  if (text === null && env.AI) {
    const input = { audio: b64(buf), task: 'transcribe' };
    if (prompt) input.initial_prompt = prompt;
    if (lang) input.language = lang;
    const r = await env.AI.run(CFG.cfStt, input);
    text = (r && r.text) || ''; engine = 'cloudflare';
  }
  if (text === null) throw new HttpError(503, 'هیچ موتور تبدیل صدایی در دسترس نیست (' + (note || 'بدون تنظیم') + ')');

  text = cleanStt(text, prompt);
  const u = engine === 'groq' ? { groqSec: Math.max(10, secs), groqReq: 1 } : { cfSec: secs, cfNeurons: secs / 60 * CFG.cfNeuronsPerMin };
  ctx.waitUntil(addUsage(env, u));
  return json({ text, engine, secs, note });
}

// ---------------- language model ----------------
async function llm(env, messages) {
  const notes = [];
  if (env.GROQ_API_KEY) {
    for (const model of CFG.groqChats) {
      try {
        const body = { model, messages, temperature: 0.2, max_completion_tokens: 8000 };
        if (model.includes('gpt-oss')) body.reasoning_effort = 'low';
        const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + env.GROQ_API_KEY, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (r.ok) {
          const j = await r.json();
          const t = llmText(j);
          if (t && t.trim()) return { text: t, engine: 'groq', tokens: (j.usage && j.usage.total_tokens) || 0 };
          notes.push(model + ': empty');
        } else notes.push(model + ': ' + r.status + ' ' + (await r.text()).slice(0, 120));
      } catch (e) { notes.push(model + ': ' + e.message); }
    }
  }
  if (env.AI) {
    for (const model of CFG.cfChats) {
      try {
        const r = await env.AI.run(model, { messages, max_tokens: 6000 });
        const t = llmText(r);
        if (t && t.trim()) {
          const usage = r && r.usage ? r.usage : {};
          const pin = usage.prompt_tokens || JSON.stringify(messages).length / 3;
          const pout = usage.completion_tokens || t.length / 3;
          return { text: t, engine: 'cloudflare', neurons: (pin + pout) / 1e6 * 60000 };
        }
        notes.push(model + ': empty');
      } catch (e) { notes.push(model + ': ' + e.message); }
    }
  }
  throw new HttpError(503, 'هوش مصنوعی پاسخ نداد (' + (notes.join(' | ') || 'هیچ موتوری تنظیم نشده') + ')');
}

function parseJSON(t) {
  const s = t.indexOf('{'), e = t.lastIndexOf('}');
  if (s >= 0 && e > s) { try { return JSON.parse(t.slice(s, e + 1)); } catch (err) { /* fall through */ } }
  return null;
}

async function aiRoute(req, env, ctx) {
  const b = await req.json();
  const action = b.action;
  const text = String(b.text || '').slice(0, 60000);
  let messages;
  if (action === 'fix' || action === 'formal') {
    if (!text.trim()) return json({ text: '' });
    const dict = String(b.dict || '').slice(0, 1500).trim();
    messages = [{ role: 'system', content: SYS[action] + (dict ? '\nThe user\'s own names and terms (always spell these exactly so): ' + dict : '') }, { role: 'user', content: text }];
  } else if (action === 'chat') {
    const hist = Array.isArray(b.history) ? b.history.slice(-10) : [];
    messages = [{ role: 'system', content: SYS.chat }];
    for (const h of hist) if (h && (h.role === 'user' || h.role === 'assistant')) messages.push({ role: h.role, content: String(h.content || '').slice(0, 4000) });
    messages.push({ role: 'user', content: 'CURRENT TEXT:\n<<<\n' + text + '\n>>>\n\nREQUEST:\n' + String(b.instruction || '').slice(0, 4000) });
  } else throw new HttpError(400, 'درخواست نامعتبر');

  const r = await llm(env, messages);
  ctx.waitUntil(addUsage(env, r.engine === 'groq' ? { groqTok: r.tokens || 0 } : { cfNeurons: r.neurons || 0 }));
  let out = r.text.trim().replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '');
  if (action === 'chat') {
    const j = parseJSON(out);
    if (j) return json({ reply: String(j.reply || 'انجام شد.'), text: typeof j.text === 'string' && j.text.trim() ? j.text : null, engine: r.engine });
    return json({ reply: out, text: null, engine: r.engine });
  }
  return json({ text: out, engine: r.engine });
}

// ---------------- projects ----------------
async function projects(req, env, path) {
  const d = await db(env);
  const id = path.split('/')[3];
  if (!id) {
    const r = await d.prepare("SELECT id,name,updated,json_array_length(data,'$.chunks') AS n FROM projects ORDER BY updated DESC LIMIT 500").all();
    return json(r.results || []);
  }
  if (!/^[a-z0-9-]{6,40}$/i.test(id)) throw new HttpError(400, 'شناسه نامعتبر');
  if (req.method === 'GET') {
    const r = await d.prepare('SELECT id,name,updated,data FROM projects WHERE id=?1').bind(id).first();
    if (!r) throw new HttpError(404, 'پروژه پیدا نشد');
    return json(Object.assign({}, JSON.parse(r.data), { id: r.id, name: r.name, updated: r.updated }));
  }
  if (req.method === 'PUT') {
    const b = await req.json();
    const name = String(b.name || 'بدون نام').slice(0, 120);
    const data = JSON.stringify({ created: b.created || Date.now(), chunks: Array.isArray(b.chunks) ? b.chunks : [], chat: Array.isArray(b.chat) ? b.chat.slice(-30) : [] });
    if (data.length > 1800000) throw new HttpError(413, 'این پروژه خیلی بزرگ شده؛ یک پروژه تازه بساز');
    const updated = Date.now();
    await d.prepare('INSERT INTO projects (id,name,updated,data) VALUES (?1,?2,?3,?4) ON CONFLICT(id) DO UPDATE SET name=excluded.name, updated=excluded.updated, data=excluded.data').bind(id, name, updated, data).run();
    return json({ ok: true, updated });
  }
  if (req.method === 'DELETE') {
    await d.prepare('DELETE FROM projects WHERE id=?1').bind(id).run();
    return json({ ok: true });
  }
  throw new HttpError(405, 'روش نامعتبر');
}

async function search(req, env) {
  const q = (new URL(req.url).searchParams.get('q') || '').trim().slice(0, 80);
  if (!q) return json([]);
  const like = '%' + q.replace(/[%_]/g, '') + '%';
  const r = await (await db(env)).prepare('SELECT id,name,updated,data FROM projects WHERE name LIKE ?1 OR data LIKE ?1 ORDER BY updated DESC LIMIT 30').bind(like).all();
  const out = (r.results || []).map(row => {
    let snip = '';
    try {
      for (const c of JSON.parse(row.data).chunks || []) {
        const i = (c.text || '').indexOf(q);
        if (i >= 0) { snip = (i > 30 ? '…' : '') + c.text.slice(Math.max(0, i - 30), i + q.length + 50).replace(/\n/g, ' '); break; }
      }
    } catch (e) { /* ignore */ }
    return { id: row.id, name: row.name, updated: row.updated, snip };
  });
  return json(out);
}

// ---------------- router ----------------
async function authed(req, env) {
  const h = req.headers.get('authorization') || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!env.APP_PASSWORD) return false;
  return same(tok, await hmac(env.APP_PASSWORD, 'sedanegar-v1'));
}

async function handle(req, env, ctx) {
  const url = new URL(req.url);
  const path = url.pathname;

  if (path === '/' || path === '/index.html') {
    return new Response(HTML, { headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'permissions-policy': 'microphone=(self)', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    } });
  }
  if (path === '/manifest.webmanifest') {
    return new Response(JSON.stringify({
      name: 'صدانگار', short_name: 'صدانگار', lang: 'fa', dir: 'rtl', start_url: '/', display: 'standalone',
      background_color: '#0e1113', theme_color: '#0e1113',
      icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
    }), { headers: { 'content-type': 'application/manifest+json' } });
  }
  if (path === '/icon.svg') return new Response(ICON, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' } });

  if (!path.startsWith('/api/')) return new Response('Not found', { status: 404 });

  if (path === '/api/login' && req.method === 'POST') {
    if (!env.APP_PASSWORD) throw new HttpError(500, 'رمز برنامه (APP_PASSWORD) در تنظیمات ورکر تعریف نشده است');
    const b = await req.json().catch(() => ({}));
    if (!same(String(b.password || ''), env.APP_PASSWORD)) {
      await new Promise(r => setTimeout(r, 1200));
      throw new HttpError(401, 'رمز اشتباه است');
    }
    return json({ token: await hmac(env.APP_PASSWORD, 'sedanegar-v1') });
  }

  if (!(await authed(req, env))) throw new HttpError(401, 'ابتدا وارد شوید');

  if (path === '/api/status') {
    let usage = {}, dbOk = true, dbErr = '';
    try { usage = await kvGet(env, 'usage:' + today(), {}); } catch (e) { dbOk = false; dbErr = e.message; }
    return json({ groq: !!env.GROQ_API_KEY, cf: !!env.AI, db: dbOk, dbErr, usage });
  }
  if (path === '/api/settings') {
    if (req.method === 'GET') return json(await kvGet(env, 'settings', {}));
    if (req.method === 'PUT') { const b = await req.json(); await kvSet(env, 'settings', b); return json({ ok: true }); }
  }
  if (path === '/api/transcribe' && req.method === 'POST') return transcribe(req, env, ctx);
  if (path === '/api/ai' && req.method === 'POST') return aiRoute(req, env, ctx);
  if (path === '/api/search') return search(req, env);
  if (path.startsWith('/api/projects')) return projects(req, env, path);
  throw new HttpError(404, 'مسیر نامعتبر');
}

export default {
  async fetch(req, env, ctx) {
    try { return await handle(req, env, ctx); }
    catch (e) { return json({ error: e.message || 'خطای ناشناخته' }, e.status || 500); }
  },
};
