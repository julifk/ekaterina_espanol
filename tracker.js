/*!
 * tracker.js - activity tracker for the course pages (automatic, with a visible notice).
 *
 * Add ONE line before </body> on every course page:
 *     <script src="tracker.js"></script>
 *
 * What it records, automatically from the first visit. The student sees a notice about it once,
 * and can switch it off at any time with the "Privacidad" link:
 *   - visits (which page, when)
 *   - active time on each page (only while the page is visible and used)
 *   - sections opened and links clicked
 *   - exercise answers marked right or wrong (if the page calls Tracker.answer)
 *   - JavaScript errors on the page
 * It never records free-text writing, passwords or anything typed outside exercises.
 *
 * Pages can report exercise results with:
 *     Tracker.answer({ id, section, ok, given, expected, prompt, attempt })
 *     Tracker.section('Participios')
 */
(function () {
  'use strict';

  // ---- SET THIS after deploying the worker (see notifier/SETUP.md) ----
  var ENDPOINT = 'https://curso-actividad.YOUR-SUBDOMAIN.workers.dev/event';
  // ---------------------------------------------------------------------

  var configured = ENDPOINT.indexOf('YOUR-SUBDOMAIN') === -1;
  var K = { sid: 'curso_sid', name: 'curso_name', consent: 'curso_consent', pending: 'curso_pending', notice: 'curso_notice' };
  var PAGE = (location.pathname.split('/').pop() || 'index.html').slice(0, 80);

  function lget(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lset(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function newId() {
    try {
      var a = new Uint8Array(8);
      crypto.getRandomValues(a);
      return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    } catch (e) {
      return String(Math.random()).slice(2, 12) + String(Date.now());
    }
  }
  function cut(x) { return String(x == null ? '' : x).slice(0, 200); }

  var sid = lget(K.sid);
  if (!sid) { sid = newId(); lset(K.sid, sid); }
  // Tracking is automatic. It stops only if the student switches it off in the privacy panel.
  function consent() { return lget(K.consent) === 'no' ? 'no' : 'yes'; }

  /* ---------- queue and sending ---------- */
  var Q = [];

  function push(type, data) {
    if (!configured || consent() !== 'yes') return;
    Q.push({ ts: Date.now(), page: PAGE, type: type, data: data || {} });
    if (Q.length >= 20) flush(false);
  }

  function readPending() {
    try { return JSON.parse(lget(K.pending) || '{}') || {}; } catch (e) { return {}; }
  }
  function writePending(p) {
    var keys = Object.keys(p);
    while (keys.length > 30) { delete p[keys.shift()]; }
    lset(K.pending, JSON.stringify(p));
  }
  function addPending(bid, body) { var p = readPending(); p[bid] = body; writePending(p); }
  function removePending(bid) { var p = readPending(); delete p[bid]; writePending(p); }

  function send(bid, body, useBeacon) {
    if (useBeacon && navigator.sendBeacon) {
      try { if (navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'text/plain' }))) return; } catch (e) {}
    }
    try {
      fetch(ENDPOINT, { method: 'POST', body: body, headers: { 'Content-Type': 'text/plain' }, keepalive: body.length < 60000 })
        .then(function (r) { if (r && r.ok) removePending(bid); })
        .catch(function () {});
    } catch (e) {}
  }

  function flush(useBeacon) {
    if (!configured || consent() !== 'yes' || !Q.length) return;
    var batch = { bid: newId(), sid: sid, name: lget(K.name) || '', events: Q.splice(0, Q.length) };
    var body = JSON.stringify(batch);
    addPending(batch.bid, body);
    send(batch.bid, body, useBeacon);
  }

  // Batches sent by beacon or lost offline stay in storage and are resent on the next page load.
  // The server ignores duplicates (same batch id and position).
  function resendPending() {
    if (!configured || consent() !== 'yes') return;
    var p = readPending();
    Object.keys(p).forEach(function (bid) { send(bid, p[bid], false); });
  }

  /* ---------- active time ---------- */
  var lastAct = Date.now();
  var active = 0;
  ['pointerdown', 'keydown', 'scroll', 'touchstart', 'mousemove'].forEach(function (ev) {
    window.addEventListener(ev, function () { lastAct = Date.now(); }, { passive: true });
  });
  setInterval(function () {
    if (consent() === 'yes' && document.visibilityState === 'visible' && Date.now() - lastAct < 60000) active++;
  }, 1000);
  function flushTime() { if (active > 0) { push('time', { secs: active }); active = 0; } }
  setInterval(function () { flushTime(); flush(false); }, 30000);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') { flushTime(); flush(true); }
  });
  window.addEventListener('pagehide', function () { flushTime(); flush(true); });

  /* ---------- automatic events ---------- */
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (a) push('nav', { text: (a.textContent || '').trim().slice(0, 80), href: (a.getAttribute('href') || '').slice(0, 120) });
  }, true);

  var errCount = 0;
  window.addEventListener('error', function (e) {
    if (errCount++ < 5) push('jserror', { msg: cut(e.message), src: String(e.filename || '').split('/').pop(), line: e.lineno || 0 });
  });
  window.addEventListener('unhandledrejection', function (e) {
    if (errCount++ < 5) push('jserror', { msg: cut(e.reason && e.reason.message ? e.reason.message : e.reason) });
  });

  /* ---------- consent banner ---------- */
  var CSS = '' +
    '.cl-bar{position:fixed;left:0;right:0;bottom:0;z-index:2147483000;background:#fff;color:#1b2433;border-top:3px solid #2f4bd8;box-shadow:0 -6px 24px rgba(0,0,0,.18);' +
    'padding:14px max(16px,env(safe-area-inset-right,0px)) calc(14px + env(safe-area-inset-bottom,0px)) max(16px,env(safe-area-inset-left,0px));font:16px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}' +
    '.cl-in{max-width:640px;margin:0 auto;display:grid;gap:10px}.cl-in p{margin:0}.cl-ru{opacity:.85}' +
    '.cl-in label{display:grid;gap:4px;font-size:14px}' +
    '.cl-in input{font:inherit;min-height:44px;padding:8px 10px;border:2px solid currentColor;border-radius:6px;background:transparent;color:inherit;max-width:100%}' +
    '.cl-btns{display:flex;gap:8px;flex-wrap:wrap}' +
    '.cl-btn{min-height:44px;padding:8px 16px;border-radius:6px;border:2px solid currentColor;background:transparent;color:inherit;font:inherit;font-weight:700;cursor:pointer}' +
    '.cl-btn.pri{background:#2f4bd8;border-color:#2f4bd8;color:#fff}' +
    '.cl-bar :focus-visible{outline:3px solid #2f4bd8;outline-offset:2px}' +
    '@media (prefers-color-scheme:dark){.cl-bar{background:#162036;color:#e9eef7;border-top-color:#8aa4ff}.cl-btn.pri{background:#8aa4ff;border-color:#8aa4ff;color:#0d1422}.cl-bar :focus-visible{outline-color:#8aa4ff}}';

  function removeBanner() {
    var b = document.getElementById('cl-consent');
    if (b && b.parentNode) b.parentNode.removeChild(b);
  }

  function showConsent() {
    if (!configured) return;
    removeBanner();
    if (!document.getElementById('cl-style')) {
      var st = document.createElement('style');
      st.id = 'cl-style';
      st.textContent = CSS;
      document.head.appendChild(st);
    }
    var bar = document.createElement('div');
    bar.id = 'cl-consent';
    bar.className = 'cl-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Privacidad');
    bar.innerHTML =
      '<div class="cl-in">' +
      '<p><strong>Privacidad.</strong> Este curso guarda tu actividad (qué haces, cuánto tiempo y tus errores en los ejercicios) y se la envía a tu profesor/a para ayudarte. No se guardan tus textos libres. Ahora está ' + (consent() === 'yes' ? 'activado.' : 'desactivado.') + '</p>' +
      '<p class="cl-ru" lang="ru"><strong>Конфиденциальность.</strong> Курс сохраняет вашу активность (что вы делаете, сколько времени и ошибки в упражнениях) и отправляет её преподавателю, чтобы помогать вам. Свободные тексты не сохраняются. Сейчас запись ' + (consent() === 'yes' ? 'включена.' : 'отключена.') + '</p>' +
      '<label>Tu nombre (opcional) · Ваше имя (необязательно)<input id="cl-name" type="text" maxlength="40" autocomplete="given-name"></label>' +
      '<div class="cl-btns"><button type="button" class="cl-btn pri" id="cl-yes">Dejar activado · Оставить включённой</button>' +
      '<button type="button" class="cl-btn" id="cl-no">Desactivar · Отключить</button></div></div>';
    document.body.appendChild(bar);
    var nameInput = document.getElementById('cl-name');
    nameInput.value = lget(K.name) || '';
    document.getElementById('cl-yes').addEventListener('click', function () {
      var n = nameInput.value.trim().slice(0, 40);
      lset(K.consent, 'yes');
      if (n) lset(K.name, n);
      removeBanner();
      push('visit', { title: cut(document.title) });
      resendPending();
    });
    document.getElementById('cl-no').addEventListener('click', function () { decline(); });
  }

  // Shown once on the first visit. Tracking is already running; this only informs the student.
  function showNotice() {
    if (!configured || document.getElementById('cl-notice')) return;
    if (!document.getElementById('cl-style')) {
      var st = document.createElement('style');
      st.id = 'cl-style';
      st.textContent = CSS;
      document.head.appendChild(st);
    }
    var bar = document.createElement('div');
    bar.id = 'cl-notice';
    bar.className = 'cl-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Aviso de privacidad');
    bar.innerHTML =
      '<div class="cl-in">' +
      '<p>Este curso guarda tu actividad (qué haces, cuánto tiempo y tus errores en los ejercicios) y se la envía a tu profesor/a para ayudarte. No se guardan tus textos libres. Puedes desactivarlo en «Privacidad», al final de la página.</p>' +
      '<p class="cl-ru" lang="ru">Курс сохраняет вашу активность (что вы делаете, сколько времени и ошибки в упражнениях) и отправляет её преподавателю, чтобы помогать вам. Свободные тексты не сохраняются. Отключить запись можно по ссылке «Privacidad» внизу страницы.</p>' +
      '<div class="cl-btns"><button type="button" class="cl-btn pri" id="cl-ok">OK · Понятно</button></div></div>';
    document.body.appendChild(bar);
    document.getElementById('cl-ok').addEventListener('click', function () {
      lset(K.notice, '1');
      var n = document.getElementById('cl-notice');
      if (n && n.parentNode) n.parentNode.removeChild(n);
    });
  }

  function decline() {
    lset(K.consent, 'no');
    Q.length = 0;
    active = 0;
    lset(K.pending, '{}');
    removeBanner();
  }

  /* ---------- public API ---------- */
  window.Tracker = {
    answer: function (o) {
      o = o || {};
      push('answer', { id: cut(o.id), section: cut(o.section), ok: !!o.ok, given: cut(o.given), expected: cut(o.expected), prompt: cut(o.prompt), attempt: o.attempt || 0 });
    },
    section: function (name) { push('section', { name: cut(name) }); },
    event: push,
    showConsent: showConsent,
    optOut: decline
  };

  function init() {
    if (!configured) {
      if (window.console && console.info) console.info('tracker.js: ENDPOINT is not set, nothing is recorded.');
      return;
    }
    if (consent() === 'yes') {
      push('visit', { title: cut(document.title) });
      resendPending();
      if (!lget(K.notice)) showNotice();
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
