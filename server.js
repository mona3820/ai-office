'use strict';

// AI Office: manager + workers backed by real Gemini calls.
// Zero-dependency Node server. The key comes ONLY from the GEMINI_API_KEY
// environment variable. It is never logged, never sent to the browser.
// Every desk state and every line the characters say comes from a real step
// or a real model reply. Nothing is simulated.

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const MODEL = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
const API_KEY = process.env.GEMINI_API_KEY || '';
const MAX_WORKERS = 3;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

// The team. Names, roles and personalities (used for tone only).
const TEAM = {
  manager: {
    id: 'manager', name: 'المهندس هاني', role: 'المدير',
    persona: 'منظّم وهادي وبيتكلم بجدية ووضوح، بيحب الترتيب والمواعيد.'
  },
  worker1: {
    id: 'worker1', name: 'سلمى', role: 'أفكار وكتابة',
    persona: 'نشيطة ومتحمسة ودمها خفيف، بتحب الإبداع وبتستخدم كلمات شبابية.',
    start: t => `يلا يا باشا! «${t}» عليّا، هطلّعها حلوة.`
  },
  worker2: {
    id: 'worker2', name: 'عم صابر', role: 'تفاصيل ومراجعة',
    persona: 'راجل خبرة هادي، بيحب الأمثال الشعبية والشغل المظبوط على مهله.',
    start: t => `بسم الله على «${t}»... الشغل على مهله بس بيطلع متين.`
  },
  publisher: {
    id: 'publisher', name: 'نور', role: 'النشر',
    persona: 'هادية وواضحة وبتتكلم بثقة وباختصار عن اللي طلع للناس، وبتطمن صاحب المكتب إن الشغل نزل فعلاً.',
    start: t => `«${t}» جاهزة عندي، هنزّلها على الصفحة.`
  },
  worker3: {
    id: 'worker3', name: 'كريم', role: 'تحليل وأرقام',
    persona: 'مهووس بالتفاصيل والدقة، بيتكلم بسرعة وبيحب يعلّق بسخرية خفيفة.',
    start: t => `ماشي، «${t}»... هفحصها بالمللي وأرجعلك.`
  }
};
const WORKER_IDS = ['worker1', 'worker2', 'worker3'];

const sleep = ms => new Promise(r => setTimeout(r, ms));
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

async function gemini(prompt, opts = {}, onRetry) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: opts.json
      ? { responseMimeType: 'application/json', temperature: opts.temp != null ? opts.temp : 0.3, maxOutputTokens: 2048 }
      : { temperature: 0.7, maxOutputTokens: 2048 }
  };
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': API_KEY },
        body: JSON.stringify(body)
      });
      if (res.status === 429 || res.status === 503) {
        lastErr = new Error('ضغط على الخدمة المجانية (حد الاستخدام)');
        if (onRetry && attempt < 4) onRetry(attempt + 1);
        await sleep(Math.min(3000 * Math.pow(2, attempt), 30000) + Math.floor(Math.random() * 700));
        continue;
      }
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        throw new Error(`Gemini رد بخطأ ${res.status}: ${t.slice(0, 180)}`);
      }
      const data = await res.json();
      const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
      const text = parts.map(p => p.text || '').join('').trim();
      if (!text) throw new Error('Gemini رد برد فاضي');
      return text;
    } catch (e) {
      lastErr = e;
      if (attempt < 4) {
        if (onRetry) onRetry(attempt + 1);
        await sleep(1500 * (attempt + 1));
      }
    }
  }
  throw lastErr || new Error('فشل غير معروف');
}

function cleanDeep(v) {
  if (typeof v === 'string') return clean(v);
  if (Array.isArray(v)) return v.map(cleanDeep);
  if (v && typeof v === 'object') { const o = {}; for (const k in v) o[k] = cleanDeep(v[k]); return o; }
  return v;
}
function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(cleanDeep(data))}\n\n`);
}

/* بيمسح أي رمز مش عربي ولا لاتيني ولا ترقيم عادي (إيموجي وأشباح) قبل أي كلام يطلع للصفحة */
const BAD_CHARS = /[^\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF\u200C\u200DA-Za-z0-9 \t\r\n.,:;!?'"()\[\]{}«»\-–—_/%+*=#&@~^$\\|<>…•]/g;
const clean = v => String(v == null ? '' : v)
  .replace(BAD_CHARS, '')
  .replace(/[ \t]{2,}/g, ' ')
  .replace(/[ \t]+\n/g, '\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

const stripFences = s => s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();

const unesc = s => s
  .replace(/\\u([0-9a-fA-F]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/\\n/g, '\n').replace(/\\r/g, '').replace(/\\t/g, ' ')
  .replace(/\\"/g, '"').replace(/\\\\/g, '\\');

/* بينضّف أي ماركداون عشان الكلام يطلع نص عادي */
const plain = v => String(v || '')
  .replace(/^#{1,6}\s*/gm, '')
  .replace(/\*\*(.+?)\*\*/g, '$1')
  .replace(/^\s*-{3,}\s*$/gm, '')
  .replace(/^\s*[-*]\s+/gm, '• ')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

/* بياخد قيمة نص من رد JSON، ولو الرد اتقطع أو مش JSON سليم بيطلّع النص برضه */
function pickField(raw, key) {
  const src = stripFences(String(raw || ''));
  try {
    const j = JSON.parse(src);
    if (j && typeof j[key] === 'string' && j[key].trim()) return j[key].trim();
  } catch (_) {}
  const m = src.match(new RegExp('"' + key + '"\\s*:\\s*"([\\s\\S]*)'));
  if (!m) return '';
  let v = m[1];
  const end = v.search(/"\s*,\s*"/);
  if (end > -1) v = v.slice(0, end); else v = v.replace(/"\s*\}?\s*$/, '');
  v = unesc(v).trim();
  return v;
}

function chatPrompt(w, text) {
  const lines = [
    `إنت ${w.name}، شغلك في المكتب: ${w.role}.`,
    `شخصيتك: ${w.persona}`,
    'بتتكلم مصري بسيط وقصير: جملتين أو تلاتة على الأكثر، وبترد على صاحب المكتب على طول من غير مقدمات ولا مجاملات.',
    'لو سألك عن حاجة برّه شغلك، قول بصراحة إن ده مش شغلك وسمّي اللي شغله فيها.',
    w.id === 'publisher'
      ? 'إنت اللي بتنزّل الشغل على الصفحة والقنوات. كلامك عن اللي طلع للناس ونتيجة النشر، ومش بتشرح إزاي الشغل بيتبني ولا أي تفاصيل تقنية.'
      : 'كلامك عن شغلك إنت بس، اللي إنت مسؤول عنه.',
    'ممنوع تذكر أسماء داخلية أو تفاصيل تقنية أو أسماء موديلات أو مفاتيح أو أي حاجة عن طريقة بناء النظام.',
    'وممنوع تمامًا تقول إن حاجة حصلت وهي ما حصلتش. لو الشغل لسه ما اتعملش، أو حاجة مش متوصلة، قول الحقيقة بصراحة من غير تجميل.',
    w.id === 'publisher'
      ? 'النشر لسه مش متوصل بأي حساب ولا صفحة. لو اتسألت عن حاجة نزلت: قول بصراحة إن لسه مفيش حاجة خرجت فعليًا، وإن اللي مستني هو إن صاحب المكتب يوصّل الصفحة والقنوات اللي هننشر عليها. عمرك ما تدّعي إن حاجة اتنشرت، وممنوع تمامًا تخترع أرقام أو تواريخ أو نتايج (مشاهدات، تفاعل، مواعيد) — لو الرقم مش معاك، قول إنه مش معاك.'
      : '',
    'ردّك كلام بيتقال بصوت عالي: من غير رموز ولا نجوم ولا قوايم ولا عناوين.',
    'كلام صاحب المكتب:',
    ' + text + '
  ];
  return lines.join('\n');
}

async function runTask(task, res) {
  const T = TEAM;
  const mgrDesk = (state, label, line) => sse(res, 'desk', { id: 'manager', state, label, line });

  // 1) المدير بيقسّم الشغلانة
  mgrDesk('working', 'بيقسّم الشغلانة', `تمام، هقسّم «${clip(task, 40)}» لخطوات.`);
  const managerPrompt = [
    'إنت مدير مكتب شاطر وبتتكلم مصري. صاحب المكتب هيديك شغلانة، قسّمها لخطوات واضحة، كل خطوة قطعة شغل حقيقية يقدر عامل واحد ينفّذها لوحده من الأول للآخر.',
    'رجّع JSON بس، من غير أي كلمة زيادة، بالشكل ده:',
    '{"steps":[{"title":"عنوان قصير للخطوة","instruction":"تعليمات كاملة وواضحة للعامل"}]}',
    `عدد الخطوات من ١ لـ ${MAX_WORKERS} على الأكثر، ولازم تغطي الشغلانة كلها.`,
    'الشغلانة:',
    '"""' + task + '"""'
  ].join('\n');

  let plan;
  try {
    plan = JSON.parse(stripFences(await gemini(managerPrompt, { json: true }, n =>
      mgrDesk('working', 'بيقسّم الشغلانة', `الخدمة المجانية زحمة، بحاول تاني (محاولة ${n + 1}).`))));
    if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) throw new Error('الخطة رجعت فاضية');
    plan.steps = plan.steps.slice(0, MAX_WORKERS).map((s, i) => ({
      title: String((s && s.title) || `خطوة ${i + 1}`).slice(0, 120),
      instruction: String((s && s.instruction) || '').slice(0, 2000) || String((s && s.title) || '')
    }));
  } catch (e) {
    mgrDesk('error', 'فيه مشكلة', 'معرفتش أقسّم الشغلانة، المشكلة قدامك تحت.');
    sse(res, 'error', { where: 'manager', message: 'المدير مقدرش يقسّم الشغلانة: ' + e.message });
    sse(res, 'done', { ok: false });
    return res.end();
  }

  const n = plan.steps.length;
  mgrDesk('done', 'وزّع الشغل', `قسّمتها ${n === 1 ? 'خطوة واحدة' : n + ' خطوات'} ووزّعتها على الفريق.`);
  sse(res, 'plan', { steps: plan.steps.map((s, i) => ({ worker: i + 1, title: s.title })) });

  // 2) العمال بينفّذوا خطوة خطوة (احترامًا للحد المجاني)
  const results = [];
  for (let i = 0; i < n; i++) {
    const step = plan.steps[i];
    const w = T[WORKER_IDS[i]];
    const deskId = w.id;
    const short = clip(step.title, 38);
    sse(res, 'desk', { id: deskId, state: 'working', label: step.title, line: w.start(short) });
    const workerPrompt = [
      `إنت ${w.name}، شغلك: ${w.role}. شخصيتك: ${w.persona} وبتكتب مصري واضح.`,
      'المدير ادّاك خطوة تنفّذها بنفسك بالكامل.',
      'الشغلانة الأصلية:',
      '"""' + task + '"""',
      `الخطوة المطلوبة منك: ${step.title}`,
      `التعليمات: ${step.instruction}`,
      'ممنوع تقول إن حاجة اتنشرت أو اترفعت على أي صفحة أو حساب — النشر لسه مش متوصل. وممنوع تخترع أرقام أو نتايج أو مواعيد حقيقية. اللي بتسلّمه هو الشغل نفسه على الورق.',
      'رجّع JSON بس بالشكل ده:',
      '{"result":"الشغل نفسه جاهز ومكتمل، مش وصف لإيه اللي هتعمله","remark":"جملة واحدة قصيرة أوي (لحد 12 كلمة) بصوتك وشخصيتك عن اللي إنت لسه عامله في الخطوة دي بالتحديد"}'
    ].join('\n');
    try {
      const raw = await gemini(workerPrompt, { json: true, temp: 0.7 }, k =>
        sse(res, 'desk', { id: deskId, state: 'working', label: step.title, line: `الخدمة المجانية زحمة، بحاول تاني (محاولة ${k + 1}).` }));
      let out = pickField(raw, 'result') || String(raw).trim();
      let remark = clip(pickField(raw, 'remark'), 110);
      out = plain(out);
      if (out.length > 2500) out = out.slice(0, 2499).trim() + '…';
      if (!remark) remark = `خلّصت «${short}».`;
      results.push({ title: step.title, result: out });
      sse(res, 'desk', { id: deskId, state: 'done', label: 'خلّص', line: remark });
      sse(res, 'step', { step: i + 1, worker: i + 1, name: w.name, title: step.title, result: out });
    } catch (e) {
      results.push({ title: step.title, error: e.message });
      sse(res, 'desk', { id: deskId, state: 'error', label: 'فيه مشكلة', line: `وقعت في «${short}»: ${clip(e.message, 60)}` });
      sse(res, 'step', { step: i + 1, worker: i + 1, name: w.name, title: step.title, error: 'العامل مقدرش يكمّل الخطوة دي: ' + e.message });
    }
  }

  const ok = results.filter(r => r.result);
  if (ok.length) {
    mgrDesk('working', 'بيلمّ النتيجة النهائية', `بلمّ شغل ${ok.length === 1 ? 'الخطوة' : ok.length + ' خطوات'} في ورقة واحدة.`);
    const collected = ok.map(r => `[${r.title}]\n${r.result}`).join('\n\n---\n\n');
    const finalPrompt = [
      'إنت المدير. العمال خلّصوا خطوات الشغلانة دي. لمّ شغلهم في مخرَج نهائي واحد مرتّب وجاهز يتسلّم لصاحب المكتب، بالمصري الواضح، من غير حشو.',
      'اكتب نص عادي زي ما بتتكلم: ممنوع أي رموز ماركداون (مفيش # ولا * ولا شرطات فاصلة) وممنوع عناوين بأقواس.',
      'الشغلانة الأصلية:',
      '"""' + task + '"""',
      'شغل العمال:',
      '"""' + collected + '"""',
      'لو أي عامل قال إن حاجة اتنشرت أو اترفعت على حساب، شيل الجملة دي. النشر لسه مش متوصل، وممنوع أي أرقام أو مواعيد مخترعة.'
    ].join('\n');
    try {
      const finalText = await gemini(finalPrompt, {}, k =>
        mgrDesk('working', 'بيلمّ النتيجة النهائية', `الخدمة المجانية زحمة، بحاول تاني (محاولة ${k + 1}).`));
      const failed = n - ok.length;
      mgrDesk('done', 'خلّص كل حاجة', failed ? `لمّيت ${ok.length} من ${n}، و${failed} فشلوا وباين تحت.` : `لمّيت الـ${n === 1 ? 'خطوة' : n + ' خطوات'}، الشغلانة جاهزة.`);
      sse(res, 'final', { text: plain(finalText) });
    } catch (e) {
      mgrDesk('error', 'فيه مشكلة', 'معرفتش ألمّ النتيجة، نتايج الخطوات تحت.');
      sse(res, 'error', { where: 'manager', message: 'التجميعة النهائية فشلت: ' + e.message + ' (نتايج الخطوات موجودة فوق)' });
    }
  }
  sse(res, 'done', { ok: ok.length > 0 });
  res.end();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => {
      data += c;
      if (data.length > 20000) { reject(new Error('الطلب كبير')); req.destroy(); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

/* ---------- حدود الاستخدام: لكل زائر + سقف يومي للمكتب كله ---------- */
const LIMITS = {
  task: { perIp: 3, windowMs: 10 * 60 * 1000, daily: 40 },
  chat: { perIp: 12, windowMs: 10 * 60 * 1000, daily: 200 }
};
const ipHits = new Map();
const dayCount = { key: '', task: 0, chat: 0 };

/* العدادات على القرص عشان تفضل موجودة بعد إعادة تشغيل السيرفر */
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '.data');
const COUNT_FILE = path.join(DATA_DIR, 'counters.json');
let countersOnDisk = false;
const IP_KEEP_MS = 60 * 60 * 1000;

function loadCounters() {
  try {
    const j = JSON.parse(fs.readFileSync(COUNT_FILE, 'utf8'));
    const now = Date.now();
    if (j && j.day === cairoDay()) {
      dayCount.key = j.day;
      dayCount.task = Number(j.task) || 0;
      dayCount.chat = Number(j.chat) || 0;
      for (const [k, arr] of Object.entries(j.ips || {})) {
        const hits = (Array.isArray(arr) ? arr : []).filter(t => now - t < IP_KEEP_MS);
        if (hits.length) ipHits.set(k, hits);
      }
    }
    countersOnDisk = true;
  } catch (_) { countersOnDisk = false; }
}
function saveCounters() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const now = Date.now(), ips = {};
    for (const [k, v] of ipHits) {
      const hits = v.filter(t => now - t < IP_KEEP_MS);
      if (hits.length) ips[k] = hits;
    }
    const tmp = COUNT_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ day: dayCount.key, task: dayCount.task, chat: dayCount.chat, ips }));
    fs.renameSync(tmp, COUNT_FILE);
    countersOnDisk = true;
  } catch (_) { countersOnDisk = false; }
}

function cairoDay() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function rollDay() {
  const k = cairoDay();
  if (dayCount.key !== k) { dayCount.key = k; dayCount.task = 0; dayCount.chat = 0; ipHits.clear(); saveCounters(); }
}
function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || 'unknown';
}
function guard(kind, req) {
  rollDay();
  const L = LIMITS[kind];
  if (dayCount[kind] >= L.daily) {
    return { code: 429, msg: 'خلاص، حد التجربة بتاع النهاردة اتملى. جرّب تاني بكرة إن شاء الله.' };
  }
  const key = kind + ':' + clientIp(req);
  const now = Date.now();
  const hits = (ipHits.get(key) || []).filter(t => now - t < L.windowMs);
  if (hits.length >= L.perIp) {
    const wait = Math.max(1, Math.ceil((L.windowMs - (now - hits[0])) / 60000));
    return { code: 429, msg: `على مهلك شوية! استنى ${wait} دقيقة وجرّب تاني.` };
  }
  hits.push(now);
  ipHits.set(key, hits);
  dayCount[kind]++;
  saveCounters();
  if (ipHits.size > 600) {
    for (const [k, v] of ipHits) { if (!v.some(t => now - t < L.windowMs)) ipHits.delete(k); }
  }
  saveCounters();
  return null;
}

loadCounters();

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');

  if (u.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    rollDay();
    return res.end(JSON.stringify({ ok: true, keyConfigured: !!API_KEY, model: MODEL, counters: countersOnDisk ? 'disk' : 'memory', day: dayCount.key, left: { task: Math.max(0, LIMITS.task.daily - dayCount.task), chat: Math.max(0, LIMITS.chat.daily - dayCount.chat) } }));
  }

  if (u.pathname === '/api/roster') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(Object.values(TEAM).map(t => ({ id: t.id, name: t.name, role: t.role }))));
  }

  if (u.pathname === '/api/chat' && req.method === 'POST') {
    if (!API_KEY) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'السيرفر مش متظبط: مفيش مفتاح' }));
    }
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'الطلب مش مظبوط' }));
    }
    const who = String(body.who || '');
    const text = String(body.text || '').trim();
    const w = TEAM[who];
    if (!w) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'مفيش حد بالاسم ده' }));
    }
    if (text.length < 1) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'اكتب كلامك الأول' }));
    }
    const block = guard('chat', req);
    if (block) {
      res.writeHead(block.code, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: block.msg }));
    }
    try {
      const reply = await gemini(chatPrompt(w, text), { temp: 0.85 });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ reply: clean(clip(reply, 420)) }));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'مقدرتش أرد دلوقتي: ' + e.message }));
    }
  }

  if (u.pathname === '/api/run' && req.method === 'POST') {
    if (!API_KEY) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'السيرفر مش متظبط: مفيش مفتاح' }));
    }
    let task = '';
    try { task = String(JSON.parse(await readBody(req)).task || '').trim(); }
    catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'الطلب مش مظبوط' }));
    }
    if (task.length < 3) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'اكتب شغلانة الأول' }));
    }
    task = task.slice(0, 4000);
    const block = guard('task', req);
    if (block) {
      res.writeHead(block.code, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: block.msg }));
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(': ok\n\n');
    try { await runTask(task, res); }
    catch (e) {
      try {
        sse(res, 'error', { where: 'server', message: 'حصل خطأ غير متوقع: ' + e.message });
        sse(res, 'done', { ok: false });
        res.end();
      } catch (_) { /* client gone */ }
    }
    return;
  }

  let p = u.pathname === '/' ? '/index.html' : u.pathname;
  p = path.normalize(p).replace(/^([/\\])+/, '');
  const file = path.join(PUBLIC_DIR, p);
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('no'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('مش موجود'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(buf);
  });
});

server.listen(PORT, () => {
  console.log(`AI Office on port ${PORT} (model ${MODEL}, key configured: ${!!API_KEY})`);
});
