/**
 * Curso actividad - Cloudflare Worker
 *
 * 1. POST /event       receives activity batches from tracker.js and stores them in D1.
 * 2. Cron (every 10 min) sends ONE email per day, at 07:00 Madrid time, about the previous day:
 *                      when the student connected, active time, what they did, and their errors.
 *                      If sending fails it retries every 10 minutes until 09:59.
 * 3. POST /send-test   sends the summary right now (header: x-admin-key). Optional ?day=YYYY-MM-DD.
 *
 * The email goes out through your form-submit service (FORM_ENDPOINT) or, if that is empty, through Resend.
 * Variables / secrets (see SETUP.md): FORM_ENDPOINT, FORM_ACCESS_KEY, FORM_ORIGIN,
 *                      RESEND_API_KEY, TO_EMAIL, FROM_EMAIL, ADMIN_KEY, ALLOWED_ORIGIN.
 */

const TZ = 'Europe/Madrid';
const SEND_HOUR = 7;
const SEND_WINDOW_HOURS = 3; // keep retrying from 07:00 until 09:59 Madrid time
const SESSION_GAP_MS = 30 * 60 * 1000;
const KEEP_DAYS = 90;
const ALLOWED_TYPES = ['visit', 'time', 'section', 'nav', 'answer', 'jserror'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/event') {
      const cors = corsHeaders(request, env);
      if (!cors) return new Response('forbidden', { status: 403 });
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405, headers: cors });
      const text = (await request.text()).slice(0, 100000);
      const batch = parseBatch(text, Date.now());
      if (!batch) return new Response('bad request', { status: 400, headers: cors });
      const stmt = env.DB.prepare(
        'INSERT OR IGNORE INTO events (bid, idx, sid, name, ts, day, page, type, data) VALUES (?,?,?,?,?,?,?,?,?)'
      );
      await env.DB.batch(
        batch.events.map((e, i) =>
          stmt.bind(batch.bid, i, batch.sid, batch.name, e.ts, madridParts(new Date(e.ts)).date, e.page, e.type, JSON.stringify(e.data))
        )
      );
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname === '/send-test' && request.method === 'POST') {
      if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) {
        return new Response('unauthorized', { status: 401 });
      }
      try {
        const result = await runDigest(env, { force: true, day: url.searchParams.get('day') || undefined });
        return Response.json(result);
      } catch (err) {
        return new Response(String(err && err.message ? err.message : err), { status: 500 });
      }
    }

    if (url.pathname === '/') return new Response('ok');
    return new Response('not found', { status: 404 });
  },

  // The cron runs every 10 minutes between 05:00 and 08:59 UTC. The first run at or after 07:00
  // Madrid time sends the summary; later runs only retry if it has not been sent yet today.
  // This works in both summer and winter time.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDigest(env).catch((err) => console.error('digest failed', err)));
  },
};

/* ---------- helpers ---------- */

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const list = String(env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (list.length && !list.includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': list.length ? origin : '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

function clip(s, n) { return String(s == null ? '' : s).slice(0, n); }

function cleanData(d) {
  const out = {};
  if (d && typeof d === 'object') {
    for (const [k, v] of Object.entries(d).slice(0, 12)) {
      out[clip(k, 30)] =
        typeof v === 'number' ? (Number.isFinite(v) ? v : 0) : typeof v === 'boolean' ? v : clip(v, 300);
    }
  }
  return out;
}

export function parseBatch(text, now) {
  let b;
  try { b = JSON.parse(text); } catch (e) { return null; }
  if (!b || typeof b.sid !== 'string' || typeof b.bid !== 'string' || !Array.isArray(b.events)) return null;
  const sid = clip(b.sid, 64);
  const bid = clip(b.bid, 64);
  if (!sid || !bid) return null;
  const name = clip(b.name, 40);
  const events = [];
  for (const e of b.events.slice(0, 100)) {
    if (!e || !ALLOWED_TYPES.includes(e.type)) continue;
    let ts = Number(e.ts);
    if (!Number.isFinite(ts) || Math.abs(ts - now) > 2 * 86400000) ts = now;
    const data = cleanData(e.data);
    if (e.type === 'time') data.secs = Math.min(Math.max(Number(data.secs) || 0, 0), 600);
    events.push({ ts, page: clip(e.page, 80), type: e.type, data });
  }
  return events.length ? { sid, bid, name, events } : null;
}

export function madridParts(d) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), time: `${p.hour}:${p.minute}` };
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/* ---------- daily digest ---------- */

async function runDigest(env, opts = {}) {
  const today = madridParts(new Date());
  if (!opts.force) {
    if (today.hour < SEND_HOUR || today.hour >= SEND_HOUR + SEND_WINDOW_HOURS) return { skipped: 'outside the 07:00-09:59 Madrid window' };
    const done = await env.DB.prepare('SELECT day FROM digests WHERE day = ?').bind(today.date).first();
    if (done) return { skipped: 'already sent today' };
  }
  const day = opts.day || addDays(today.date, -1);
  const { results } = await env.DB
    .prepare('SELECT sid, name, ts, page, type, data FROM events WHERE day = ? ORDER BY ts')
    .bind(day)
    .all();
  const report = buildReport(day, results || []);
  await sendEmail(env, report);
  if (!opts.force) {
    await env.DB.prepare('INSERT OR REPLACE INTO digests (day, sent_at) VALUES (?, ?)').bind(today.date, Date.now()).run();
    await env.DB.prepare('DELETE FROM events WHERE day < ?').bind(addDays(today.date, -KEEP_DAYS)).run();
  }
  return { sent: report.subject };
}

async function sendEmail(env, report) {
  if (env.FORM_ENDPOINT) return sendViaForm(env, report);
  return sendViaResend(env, report);
}

// Posts the summary to your form-submit service (Formspree, Web3Forms, FormSubmit, ...).
// The service decides who receives it, so no recipient address is needed here.
async function sendViaForm(env, report) {
  const payload = {
    subject: report.subject,
    _subject: report.subject,
    name: 'Curso (resumen diario)',
    message: report.text,
    _captcha: 'false',
  };
  if (env.TO_EMAIL) payload.email = env.TO_EMAIL;
  if (env.FORM_ACCESS_KEY) payload.access_key = env.FORM_ACCESS_KEY;
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (env.FORM_ORIGIN) { headers.Origin = env.FORM_ORIGIN; headers.Referer = env.FORM_ORIGIN + '/'; }
  const res = await fetch(env.FORM_ENDPOINT, { method: 'POST', headers, body: JSON.stringify(payload) });
  const body = await res.text();
  let json = null;
  try { json = JSON.parse(body); } catch (e) { /* not JSON */ }
  if (!res.ok || (json && (json.success === false || json.ok === false))) {
    throw new Error('Form service error ' + res.status + ': ' + body.slice(0, 300));
  }
}

async function sendViaResend(env, report) {
  if (!env.RESEND_API_KEY || !env.TO_EMAIL) throw new Error('RESEND_API_KEY and TO_EMAIL must be set');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.FROM_EMAIL || 'Curso <onboarding@resend.dev>',
      to: [env.TO_EMAIL],
      subject: report.subject,
      html: report.html,
      text: report.text,
    }),
  });
  if (!res.ok) throw new Error('Resend error ' + res.status + ': ' + (await res.text()));
}

/* ---------- report ---------- */

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function fmtTime(ts) {
  return new Intl.DateTimeFormat('es-ES', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ts));
}
function fmtDate(day) { const [y, m, d] = day.split('-'); return `${d}/${m}/${y}`; }
function fmtDur(secs) {
  secs = Math.round(secs);
  if (secs < 60) return `${secs} s`;
  const m = Math.floor(secs / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

function summarize(s) {
  const ev = s.events.slice().sort((a, b) => a.ts - b.ts);
  const sessions = [];
  let cur = null;
  const pages = {};
  const sections = {};
  const nav = {};
  const wrong = {};
  const solved = new Set();
  const jsErrors = {};
  const answerLog = [];
  let totalSecs = 0, answers = 0, correct = 0, firstTry = 0, firstTryOk = 0;

  for (const e of ev) {
    if (!cur || e.ts - cur.end > SESSION_GAP_MS) { cur = { start: e.ts, end: e.ts, secs: 0 }; sessions.push(cur); }
    cur.end = e.ts;
    const p = pages[e.page] || (pages[e.page] = { visits: 0, secs: 0 });
    if (e.type === 'visit') p.visits++;
    if (e.type === 'time') { const n = Number(e.data.secs) || 0; cur.secs += n; p.secs += n; totalSecs += n; }
    if (e.type === 'section') { const k = `${e.page} › ${e.data.name}`; sections[k] = (sections[k] || 0) + 1; }
    if (e.type === 'nav') { const k = e.data.text || e.data.href; nav[k] = (nav[k] || 0) + 1; }
    if (e.type === 'jserror') { const k = `${e.page}: ${e.data.msg}`; jsErrors[k] = (jsErrors[k] || 0) + 1; }
    if (e.type === 'answer') {
      answers++;
      answerLog.push({ ts: e.ts, page: e.page, section: e.data.section, prompt: e.data.prompt, given: e.data.given, expected: e.data.expected, ok: !!e.data.ok });
      const key = `${e.page}|${e.data.id}`;
      if (e.data.ok) { correct++; solved.add(key); }
      else {
        const w = wrong[key] || (wrong[key] = { page: e.page, section: e.data.section, prompt: e.data.prompt, expected: e.data.expected, given: [], count: 0, key });
        w.count++;
        if (e.data.given && !w.given.includes(e.data.given)) w.given.push(e.data.given);
      }
      if (Number(e.data.attempt) === 1) { firstTry++; if (e.data.ok) firstTryOk++; }
    }
  }
  const wrongList = Object.values(wrong).sort((a, b) => b.count - a.count);
  wrongList.forEach((w) => { w.solved = solved.has(w.key); });
  return {
    name: s.name || `Alumno/a (${s.sid.slice(0, 4)})`,
    sessions, pages, sections, nav, jsErrors, wrongList, answerLog,
    totalSecs, answers, correct, wrongCount: answers - correct, firstTry, firstTryOk,
  };
}

export function buildReport(day, rows) {
  const bySid = new Map();
  for (const r of rows) {
    let data = {};
    try { data = JSON.parse(r.data || '{}'); } catch (e) { /* ignore */ }
    if (!bySid.has(r.sid)) bySid.set(r.sid, { sid: r.sid, name: '', events: [] });
    const s = bySid.get(r.sid);
    if (r.name) s.name = r.name;
    s.events.push({ ts: r.ts, page: r.page, type: r.type, data });
  }
  const students = [...bySid.values()].map(summarize);
  const date = fmtDate(day);

  if (!students.length) {
    return {
      subject: `Curso · ${date} · sin actividad`,
      html: `<p>No hubo actividad en el curso el ${esc(date)}.</p>`,
      text: `No hubo actividad en el curso el ${date}.`,
    };
  }

  const totalMin = Math.round(students.reduce((a, s) => a + s.totalSecs, 0) / 60);
  const totalWrong = students.reduce((a, s) => a + s.wrongCount, 0);
  const subject = `Curso · ${date} · ${totalMin} min · ${totalWrong} errores`;

  let html = `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;color:#1b2433;max-width:680px"><h2 style="margin:0 0 4px">Resumen del curso</h2><p style="margin:0 0 16px;color:#5d6b82">${esc(date)}</p>`;
  let text = `RESUMEN DEL CURSO · ${date}\n`;
  const th = 'text-align:left;padding:6px 8px;border-bottom:2px solid #d5dce8;font-size:13px;color:#5d6b82';
  const td = 'padding:6px 8px;border-bottom:1px solid #e6ebf3;vertical-align:top;font-size:14px';

  for (const s of students) {
    const pct = s.answers ? Math.round((100 * s.correct) / s.answers) : 0;
    const pctFirst = s.firstTry ? Math.round((100 * s.firstTryOk) / s.firstTry) : 0;
    html += `<h3 style="margin:22px 0 6px;border-top:3px solid #1b2433;padding-top:10px">${esc(s.name)}</h3>`;
    text += `\n=== ${s.name} ===\n`;

    html += `<p style="margin:0 0 6px"><strong>Accesos:</strong> ${s.sessions.length} sesión(es) · <strong>tiempo activo:</strong> ${esc(fmtDur(s.totalSecs))}</p><ul style="margin:0 0 10px;padding-left:20px">`;
    text += `Accesos: ${s.sessions.length} sesión(es) · tiempo activo: ${fmtDur(s.totalSecs)}\n`;
    for (const x of s.sessions) {
      const line = `${fmtTime(x.start)}–${fmtTime(x.end)} (≈ ${fmtDur(x.secs)} activos)`;
      html += `<li>${esc(line)}</li>`;
      text += `  - ${line}\n`;
    }
    html += '</ul>';

    html += `<table style="border-collapse:collapse;width:100%;margin:6px 0 12px"><tr><th style="${th}">Página</th><th style="${th}">Visitas</th><th style="${th}">Tiempo</th></tr>`;
    text += 'Páginas:\n';
    for (const [pg, v] of Object.entries(s.pages).sort((a, b) => b[1].secs - a[1].secs)) {
      html += `<tr><td style="${td}">${esc(pg)}</td><td style="${td}">${v.visits}</td><td style="${td}">${esc(fmtDur(v.secs))}</td></tr>`;
      text += `  - ${pg}: ${v.visits} visita(s), ${fmtDur(v.secs)}\n`;
    }
    html += '</table>';

    const secs = Object.entries(s.sections);
    if (secs.length) {
      html += `<p style="margin:0 0 4px"><strong>Secciones abiertas:</strong> ${secs.map(([k, n]) => `${esc(k)}${n > 1 ? ' ×' + n : ''}`).join(' · ')}</p>`;
      text += `Secciones abiertas: ${secs.map(([k, n]) => k + (n > 1 ? ' x' + n : '')).join(' · ')}\n`;
    }
    const navs = Object.entries(s.nav);
    if (navs.length) {
      html += `<p style="margin:0 0 4px"><strong>Enlaces pulsados:</strong> ${navs.map(([k, n]) => `${esc(k)}${n > 1 ? ' ×' + n : ''}`).join(' · ')}</p>`;
      text += `Enlaces pulsados: ${navs.map(([k, n]) => k + (n > 1 ? ' x' + n : '')).join(' · ')}\n`;
    }

    html += `<p style="margin:10px 0 4px"><strong>Ejercicios:</strong> ${s.answers} respuestas · ${s.correct} correctas (${pct}%) · ${s.wrongCount} errores · acierto a la primera ${pctFirst}% (${s.firstTryOk}/${s.firstTry})</p>`;
    text += `Ejercicios: ${s.answers} respuestas · ${s.correct} correctas (${pct}%) · ${s.wrongCount} errores · acierto a la primera ${pctFirst}%\n`;

    if (s.wrongList.length) {
      html += `<table style="border-collapse:collapse;width:100%;margin:6px 0 12px"><tr><th style="${th}">Ejercicio</th><th style="${th}">Respondió</th><th style="${th}">Correcto</th><th style="${th}">Veces</th><th style="${th}">Estado</th></tr>`;
      text += 'Errores:\n';
      for (const w of s.wrongList.slice(0, 25)) {
        const where = `${w.section ? w.section + ' › ' : ''}${w.prompt || ''}`;
        const given = w.given.slice(0, 3).join(' | ');
        html += `<tr><td style="${td}">${esc(where)}<div style="color:#5d6b82;font-size:12px">${esc(w.page)}</div></td><td style="${td}">${esc(given)}</td><td style="${td}">${esc(w.expected)}</td><td style="${td}">${w.count}</td><td style="${td}">${w.solved ? 'ya acertado' : 'sin resolver'}</td></tr>`;
        text += `  - [${w.page}] ${where}\n      respondió: ${given}\n      correcto: ${w.expected}\n      veces: ${w.count} · ${w.solved ? 'ya acertado' : 'sin resolver'}\n`;
      }
      if (s.wrongList.length > 25) {
        html += `<tr><td style="${td}" colspan="5">… y ${s.wrongList.length - 25} más</td></tr>`;
        text += `  … y ${s.wrongList.length - 25} más\n`;
      }
      html += '</table>';
    }

    if (s.answerLog.length) {
      html += `<p style="margin:14px 0 4px"><strong>Todas las respuestas, en orden:</strong></p><table style="border-collapse:collapse;width:100%;margin:6px 0 12px"><tr><th style="${th}">Hora</th><th style="${th}">Ejercicio</th><th style="${th}">Eligió</th><th style="${th}">Correcto</th><th style="${th}">Resultado</th></tr>`;
      text += 'Todas las respuestas, en orden:\n';
      for (const a of s.answerLog.slice(0, 200)) {
        const where = `${a.section ? a.section + ' › ' : ''}${a.prompt || ''}`;
        html += `<tr><td style="${td}">${esc(fmtTime(a.ts))}</td><td style="${td}">${esc(where)}</td><td style="${td}">${esc(a.given)}</td><td style="${td}">${esc(a.expected)}</td><td style="${td}">${a.ok ? '✓ correcta' : '✕ error'}</td></tr>`;
        text += `  ${fmtTime(a.ts)} ${a.ok ? '✓' : '✕'} ${where} | eligió: ${a.given} | correcto: ${a.expected}\n`;
      }
      if (s.answerLog.length > 200) {
        html += `<tr><td style="${td}" colspan="5">… y ${s.answerLog.length - 200} más</td></tr>`;
        text += `  … y ${s.answerLog.length - 200} más\n`;
      }
      html += '</table>';
    }

    const js = Object.entries(s.jsErrors);
    if (js.length) {
      html += `<p style="margin:10px 0 4px;color:#b3261e"><strong>Errores técnicos de la página:</strong> ${js.map(([k, n]) => `${esc(k)}${n > 1 ? ' ×' + n : ''}`).join(' · ')}</p>`;
      text += `Errores técnicos: ${js.map(([k, n]) => k + (n > 1 ? ' x' + n : '')).join(' · ')}\n`;
    }
  }
  html += '</div>';
  return { subject, html, text };
}
