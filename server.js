'use strict';

// AI Office: manager + workers backed by real Gemini calls.
// Zero-dependency Node server. The key comes ONLY from the GEMINI_API_KEY
// environment variable. It is never logged, never sent to the browser.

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

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function gemini(prompt, opts = {}) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: opts.json
      ? { responseMimeType: 'application/json', temperature: 0.3 }
      : { temperature: 0.7 }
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
        lastErr = new Error('ضغط على الخدمة المجانية (حد الاستخدام)، بنحاول تاني');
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
      if (attempt < 4) await sleep(1500 * (attempt + 1));
    }
  }
  throw lastErr || new Error('فشل غير معروف');
}

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

const stripFences = s => s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();

async function runTask(task, res) {
  sse(res, 'desk', { id: 'manager', state: 'working', label: 'بيقسّم الشغلانة' });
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
    plan = JSON.parse(stripFences(await gemini(managerPrompt, { json: true })));
    if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) throw new Error('الخطة رجعت فاضية');
    plan.steps = plan.steps.slice(0, MAX_WORKERS).map((s, i) => ({
      title: String((s && s.title) || `خطوة ${i + 1}`).slice(0, 120),
      instruction: String((s && s.instruction) || '').slice(0, 2000) || String((s && s.title) || '')
    }));
  } catch (e) {
    sse(res, 'desk', { id: 'manager', state: 'error', label: 'فيه مشكلة' });
    sse(res, 'error', { where: 'manager', message: 'المدير مقدرش يقسّم الشغلانة: ' + e.message });
    sse(res, 'done', { ok: false });
    return res.end();
  }

  sse(res, 'desk', { id: 'manager', state: 'done', label: 'قسّم الشغلانة' });
  sse(res, 'plan', { steps: plan.steps.map((s, i) => ({ worker: i + 1, title: s.title })) });

  const results = [];
  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];
    const deskId = 'worker' + (i + 1);
    sse(res, 'desk', { id: deskId, state: 'working', label: step.title });
    const workerPrompt = [
      `إنت العامل رقم ${i + 1} في مكتب، وبتكتب مصري واضح. المدير ادّاك خطوة تنفّذها بنفسك بالكامل.`,
      'الشغلانة الأصلية:',
      '"""' + task + '"""',
      `الخطوة المطلوبة منك: ${step.title}`,
      `التعليمات: ${step.instruction}`,
      'نفّذ الخطوة فعليًا ورجّع الشغل نفسه جاهز، مش وصف لإيه اللي هتعمله.'
    ].join('\n');
    try {
      const out = await gemini(workerPrompt);
      results.push({ title: step.title, result: out });
      sse(res, 'desk', { id: deskId, state: 'done', label: 'خلّص' });
      sse(res, 'step', { step: i + 1, worker: i + 1, title: step.title, result: out });
    } catch (e) {
      results.push({ title: step.title, error: e.message });
      sse(res, 'desk', { id: deskId, state: 'error', label: 'فيه مشكلة' });
      sse(res, 'step', { step: i + 1, worker: i + 1, title: step.title, error: 'العامل مقدرش يكمّل الخطوة دي: ' + e.message });
    }
  }

  const ok = results.filter(r => r.result);
  if (ok.length) {
    sse(res, 'desk', { id: 'manager', state: 'working', label: 'بيلمّ النتيجة النهائية' });
    const collected = ok.map(r => `[${r.title}]\n${r.result}`).join('\n\n---\n\n');
    const finalPrompt = [
      'إنت المدير. العمال خلّصوا خطوات الشغلانة دي. لمّ شغلهم في مخرَج نهائي واحد مرتّب وجاهز يتسلّم لصاحب المكتب، بالمصري الواضح، من غير حشو.',
      'الشغلانة الأصلية:',
      '"""' + task + '"""',
      'شغل العمال:',
      '"""' + collected + '"""'
    ].join('\n');
    try {
      const finalText = await gemini(finalPrompt);
      sse(res, 'desk', { id: 'manager', state: 'done', label: 'خلّص كل حاجة' });
      sse(res, 'final', { text: finalText });
    } catch (e) {
      sse(res, 'desk', { id: 'manager', state: 'error', label: 'فيه مشكلة' });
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

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');

  if (u.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, keyConfigured: !!API_KEY, model: MODEL }));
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
