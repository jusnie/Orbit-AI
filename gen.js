/**
 * OrbitAi media studio — adds Image / Video mode buttons to the TOP of the
 * type bar (footer .bar) of the OrbitAi chat UI.
 *
 * - Chat mode (default) is untouched: the app's own send pipeline runs.
 * - Image / Video mode: Enter or the send button is intercepted (capture phase)
 *   and the prompt is sent to the OrbitAi gateway instead:
 *       POST {base}/images/generations   (sync, returns image)
 *       POST {base}/videos  ->  poll GET {base}/videos/:id  ->  content bytes
 * - Auth: the visitor's own sk-orbit key (minted at /keys/), stored in
 *   localStorage under orbit_user_key. The provider key never reaches the browser.
 * - Base URL: localStorage orbit_api_base (shared with /keys/) or same-origin /api/v1.
 */
(function () {
  'use strict';

  var LS_KEY = 'orbit_user_key';
  var LS_BASE = 'orbit_api_base';
  var IMG_FB = ['bytedance-seed/seedream-4.5', 'black-forest-labs/flux.2-klein-4b'];
  var VID_FB = ['bytedance-seed/seedance-2', 'google/veo-3.1', 'minimax/hailuo-3'];
  var mode = 'chat';
  var busy = false;
  var pending = null; // prompt waiting for a key

  function apiBase() {
    var b = (localStorage.getItem(LS_BASE) || '').replace(/\/+$/, '');
    return b || location.origin + '/api/v1';
  }
  function key() {
    return localStorage.getItem(LS_KEY) || '';
  }
  function authHeaders() {
    return { authorization: 'Bearer ' + key(), 'content-type': 'application/json' };
  }
  function sleep(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  }

  /* ---------- inject styles ---------- */
  var css = document.createElement('style');
  css.textContent = [
    '.genrow{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:0 0 8px}',
    '.gb{border:1px solid var(--line);background:none;color:var(--mut);border-radius:99px;padding:4px 13px;',
    "font:500 13px 'Geist',system-ui,sans-serif;cursor:pointer;line-height:1.45;transition:background .2s,color .2s,border-color .2s}",
    '.gb:hover{color:var(--fg);border-color:var(--mut)}',
    '.gb.on{background:var(--fg);color:var(--bg);border-color:var(--fg)}',
    '#genModel{margin-left:auto;border:1px solid var(--line);background:var(--card);color:var(--fg);',
    "border-radius:99px;padding:5px 10px;font:500 12.5px 'Geist',system-ui,sans-serif;outline:none;max-width:54%;cursor:pointer}",
    '#genModel[hidden]{display:none}',
    '.gstatus{color:var(--mut);font-size:14.5px}',
    '.gerr{color:#ff6b6b}',
    '.gmedia{display:block;max-width:100%;border-radius:16px;margin-top:6px;border:1px solid var(--line)}',
    '.gcap{font-size:12px;color:var(--mut);margin-top:6px}',
    '.gcap a{color:var(--fg)}',
    '#genKo{position:fixed;inset:0;z-index:400;background:rgba(0,0,0,.7);display:grid;place-items:center;',
    'padding:16px;backdrop-filter:blur(3px)}',
    '#genKo[hidden]{display:none}',
    '.gkb{width:min(400px,100%);background:var(--card);border:1px solid var(--line);border-radius:20px;',
    'padding:22px;display:grid;gap:12px;box-shadow:0 30px 70px -24px rgba(0,0,0,.85)}',
    ".gkb h3{font:400 23px 'Instrument Serif',Georgia,serif;margin:0}",
    '.gkb p{margin:0;font-size:13.5px;color:var(--mut);line-height:1.55}',
    '.gkb code{background:var(--bg);padding:1px 5px;border-radius:5px;font-size:12px}',
    '.gkb input{width:100%;padding:11px 13px;border-radius:10px;border:1px solid var(--line);',
    'background:var(--bg);color:var(--fg);font:14px ui-monospace,Menlo,monospace;outline:none}',
    '.gkb input:focus{border-color:var(--mut)}',
    '.gkb .ga{display:flex;gap:8px}',
    '.gkb .ga button{flex:1;padding:10px;border-radius:99px;border:1px solid var(--line);background:none;',
    "color:var(--fg);font:500 14px 'Geist',system-ui,sans-serif;cursor:pointer}",
    '.gkb .ga button:hover{border-color:var(--mut)}',
    '.gkb .ga button.pri{background:var(--fg);color:var(--bg);border-color:var(--fg)}',
    '.gkb a{color:var(--fg);font-size:13px;text-decoration-color:var(--mut)}',
  ].join('');
  document.head.appendChild(css);

  /* ---------- key modal (built once, on demand) ---------- */
  var modal = null;
  function openKeyModal(msg) {
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'genKo';
      modal.hidden = true;
      modal.innerHTML =
        '<div class="gkb" role="dialog" aria-label="Connect API key">' +
        '<h3>Connect your OrbitAi key</h3>' +
        '<p id="genKm">Image &amp; video generation runs through your gateway. Paste an ' +
        '<code>sk-orbit-…</code> key — it stays in this browser only.</p>' +
        '<input id="genKi" type="password" placeholder="sk-orbit-…" autocomplete="off" spellcheck="false">' +
        '<div class="ga"><button type="button" id="genKc">Cancel</button>' +
        '<button type="button" id="genKs" class="pri">Save &amp; generate</button></div>' +
        '<a href="/keys/" target="_blank" rel="noopener">↗ Get a key at /keys/</a>' +
        '</div>';
      document.body.appendChild(modal);
      modal.addEventListener('click', function (e) {
        if (e.target === modal) closeKeyModal();
      });
      modal.querySelector('#genKc').addEventListener('click', closeKeyModal);
      modal.querySelector('#genKs').addEventListener('click', function () {
        var v = modal.querySelector('#genKi').value.trim();
        if (!v) return;
        localStorage.setItem(LS_KEY, v);
        var p = pending; // grab BEFORE closeKeyModal() clears it
        pending = null;
        closeKeyModal();
        if (mode !== 'chat') loadModels(kindOf(mode)); // refresh list now that we can authenticate
        if (p) runGeneration(p);
      });
      modal.querySelector('#genKi').addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.key === 'Enter') modal.querySelector('#genKs').click();
        if (e.key === 'Escape') closeKeyModal();
      });
    }
    if (msg) modal.querySelector('#genKm').textContent = msg;
    modal.querySelector('#genKi').value = '';
    modal.hidden = false;
    setTimeout(function () {
      modal.querySelector('#genKi').focus();
    }, 30);
  }
  function closeKeyModal() {
    if (modal) modal.hidden = true;
    pending = null;
  }

  /* ---------- type-bar buttons ---------- */
  var bar = document.querySelector('footer .bar');
  if (!bar) return;
  var inp = document.getElementById('inp');
  var chatEl = document.getElementById('chat');

  var row = document.createElement('div');
  row.className = 'genrow';
  row.innerHTML =
    '<button type="button" class="gb on" data-m="chat">💬 Chat</button>' +
    '<button type="button" class="gb" data-m="image">🖼 Image</button>' +
    '<button type="button" class="gb" data-m="video">🎥 Video</button>';
  var sel = document.createElement('select');
  sel.id = 'genModel';
  sel.hidden = true;
  sel.setAttribute('aria-label', 'Generation model');
  row.appendChild(sel);
  bar.insertBefore(row, bar.firstChild);

  var btns = row.querySelectorAll('.gb');
  var PLACEHOLDERS = {
    chat: 'Ask anything',
    image: 'Describe the image to generate…',
    video: 'Describe the video to generate…',
  };
  /** UI mode -> gateway resource kind (plural) */
  function kindOf(m) {
    return m === 'image' ? 'images' : m === 'video' ? 'videos' : '';
  }

  function setMode(m) {
    mode = m;
    for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('on', btns[i].dataset.m === m);
    if (inp) inp.placeholder = PLACEHOLDERS[m] || PLACEHOLDERS.chat;
    sel.hidden = m === 'chat';
    if (m !== 'chat') loadModels(kindOf(m));
  }

  for (var i = 0; i < btns.length; i++) {
    (function (b) {
      b.addEventListener('click', function (e) {
        e.stopPropagation();
        setMode(b.dataset.m);
      });
    })(btns[i]);
  }

  /* ---------- model lists ---------- */
  var loadedFor = '';
  function fillSelect(ids, preferred) {
    sel.innerHTML = '';
    for (var j = 0; j < ids.length; j++) {
      var o = document.createElement('option');
      o.value = ids[j];
      o.textContent = ids[j];
      sel.appendChild(o);
    }
    if (preferred && ids.indexOf(preferred) !== -1) sel.value = preferred;
  }
  function loadModels(kind) {
    if (loadedFor === kind + ':' + key()) return; // already loaded for this mode+key
    loadedFor = kind + ':' + key();
    var fb = kind === 'images' ? IMG_FB : VID_FB;
    fillSelect(fb, null);
    if (!key()) return; // unauthenticated: keep the curated fallback list
    fetch(apiBase() + '/' + kind + '/models', { headers: { authorization: 'Bearer ' + key() } })
      .then(function (r) {
        if (r.status === 401) {
          localStorage.removeItem(LS_KEY);
          loadedFor = '';
          return null;
        }
        return r.json();
      })
      .then(function (j) {
        if (!j) return;
        var list = Array.isArray(j) ? j : j.data || j.models || [];
        var ids = list
          .map(function (m) {
            return typeof m === 'string' ? m : m.id || m.name;
          })
          .filter(Boolean);
        if (ids.length) fillSelect(ids, sel.value || ids[0]);
      })
      .catch(function () {
        /* offline / gateway down — fallback list already shown */
      });
  }

  /* ---------- chat bubbles for results ---------- */
  function addMsg() {
    var wrap = document.createElement('div');
    wrap.className = 'msg';
    var body = document.createElement('div');
    body.className = 'body';
    var txt = document.createElement('div');
    txt.className = 'txt';
    body.appendChild(txt);
    wrap.appendChild(body);
    chatEl.appendChild(wrap);
    scrollDown();
    return txt;
  }
  function addUserBubble(text) {
    var wrap = document.createElement('div');
    wrap.className = 'msg user';
    var b = document.createElement('div');
    b.className = 'bub';
    b.textContent = text; // no innerHTML — user text is never markup
    wrap.appendChild(b);
    chatEl.appendChild(wrap);
    scrollDown();
  }
  function scrollDown() {
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
  }
  function who(txt, label) {
    var w = document.createElement('div');
    w.className = 'who';
    w.textContent = label;
    txt.appendChild(w);
  }

  /* ---------- the generation flow ---------- */
  function fail(txt, message) {
    txt.innerHTML = '';
    var p = document.createElement('div');
    p.className = 'gstatus gerr';
    p.textContent = '⚠ ' + message;
    txt.appendChild(p);
    scrollDown();
  }

  function apiFail(status, body, txt) {
    if (status === 401 || status === 403) {
      localStorage.removeItem(LS_KEY);
      loadedFor = '';
      fail(txt, 'API key rejected — add a fresh one to continue.');
      openKeyModal('That key was rejected by the gateway. Paste a valid sk-orbit… key.');
      return true;
    }
    var msg = 'Request failed (HTTP ' + status + ')';
    try {
      var j = JSON.parse(body);
      if (j && j.error && j.error.message) msg = j.error.message;
    } catch (e) {
      /* not JSON */
    }
    fail(txt, msg);
    return true;
  }

  function runGeneration(prompt) {
    if (busy) return;
    var kind = mode; // 'image' | 'video'
    var model = sel.value;
    if (!key()) {
      pending = prompt;
      openKeyModal();
      return;
    }
    busy = true;
    addUserBubble(prompt);
    var txt = addMsg();
    who(txt, kind === 'image' ? '🎨 Image · ' + model : '🎥 Video · ' + model);
    var status = document.createElement('div');
    status.className = 'gstatus';
    status.textContent = kind === 'image' ? 'Painting your image…' : 'Rolling video… this can take a minute or two.';
    txt.appendChild(status);
    scrollDown();

    var done = function () {
      busy = false;
    };

    if (kind === 'image') {
      fetch(apiBase() + '/images/generations', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ model: model, prompt: prompt }),
      })
        .then(function (r) {
          return r.text().then(function (t) {
            if (!r.ok) throw { http: r.status, body: t };
            var j = JSON.parse(t);
            var d = (j.data && j.data[0]) || {};
            var url = d.url || (d.b64_json ? 'data:image/png;base64,' + d.b64_json : null);
            if (!url) throw { http: 200, body: t };
            status.remove();
            var img = document.createElement('img');
            img.className = 'gmedia';
            img.src = url;
            img.alt = prompt;
            img.onload = scrollDown;
            txt.appendChild(img);
            var cap = document.createElement('div');
            cap.className = 'gcap';
            if (d.url) {
              var a = document.createElement('a');
              a.href = url;
              a.target = '_blank';
              a.rel = 'noopener';
              a.textContent = '↗ open full size';
              cap.appendChild(a);
            }
            cap.appendChild(document.createTextNode(' · ' + model));
            txt.appendChild(cap);
            scrollDown();
            done();
          });
        })
        .catch(function (e) {
          if (e && e.http) apiFail(e.http, e.body, txt);
          else fail(txt, e && e.message ? e.message : String(e));
          done();
        });
      return;
    }

    /* video: submit -> poll -> download */
    fetch(apiBase() + '/videos', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ model: model, prompt: prompt }),
    })
      .then(function (r) {
        return r.text().then(function (t) {
          if (!r.ok) throw { http: r.status, body: t };
          var j = JSON.parse(t);
          if (!j.id) throw { http: 200, body: t };
          return pollVideo(j.id, status, txt, 0);
        });
      })
      .then(function (url) {
        status.remove();
        var vid = document.createElement('video');
        vid.className = 'gmedia';
        vid.controls = true;
        vid.autoplay = true;
        vid.loop = true;
        vid.muted = true;
        vid.playsInline = true;
        vid.src = url;
        vid.onloadeddata = scrollDown;
        txt.appendChild(vid);
        var cap = document.createElement('div');
        cap.className = 'gcap';
        cap.textContent = model;
        txt.appendChild(cap);
        scrollDown();
        done();
      })
      .catch(function (e) {
        if (e && e.http) apiFail(e.http, e.body, txt);
        else fail(txt, e && e.message ? e.message : String(e));
        done();
      });
  }

  function pollVideo(id, status, txt, n) {
    if (n > 72) return Promise.reject(new Error('Timed out after ~6 minutes.'));
    return sleep(5000).then(function () {
      return fetch(apiBase() + '/videos/' + encodeURIComponent(id), {
        headers: { authorization: 'Bearer ' + key() },
      }).then(function (r) {
        return r.text().then(function (t) {
          if (!r.ok) throw { http: r.status, body: t };
          var j = JSON.parse(t);
          if (j.status === 'completed') {
            var signed = j.urls && j.urls[0];
            if (signed) return signed;
            return fetch(apiBase() + '/videos/' + encodeURIComponent(id) + '/content', {
              headers: { authorization: 'Bearer ' + key() },
            }).then(function (c) {
              if (!c.ok) return c.text().then(function (tt) {
                throw { http: c.status, body: tt };
              });
              return c.blob().then(function (b) {
                return URL.createObjectURL(b);
              });
            });
          }
          if (j.status === 'failed' || j.status === 'cancelled' || j.status === 'expired') {
            var m = (j.error && (j.error.message || j.error.code)) || j.status;
            throw new Error('Video generation ' + j.status + ': ' + m);
          }
          var pct = typeof j.progress === 'number' ? ' (' + Math.round(j.progress) + '%)' : '';
          status.textContent =
            (j.status === 'in_progress' ? 'Rendering your video' : 'Waiting in queue') + pct + '…';
          return pollVideo(id, status, txt, n + 1);
        });
      });
    });
  }

  /* ---------- intercept Enter / send while a gen mode is active ---------- */
  function active() {
    return mode !== 'chat';
  }

  document.addEventListener(
    'keydown',
    function (e) {
      if (!active() || e.target !== inp) return;
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.stopImmediatePropagation();
        e.preventDefault();
        var v = (inp.value || '').trim();
        if (!v || busy) return;
        inp.value = '';
        if (inp.dispatchEvent) inp.dispatchEvent(new Event('input', { bubbles: true }));
        runGeneration(v);
      }
      // Shift+Enter (newlines) and other keys: let the app handle them normally.
    },
    true
  );

  document.addEventListener(
    'click',
    function (e) {
      if (!active()) return;
      var t = e.target;
      if (t && t.closest && t.closest('#send')) {
        e.stopImmediatePropagation();
        e.preventDefault();
        if (busy) return;
        var v = (inp.value || '').trim();
        if (!v) return;
        inp.value = '';
        if (inp.dispatchEvent) inp.dispatchEvent(new Event('input', { bubbles: true }));
        runGeneration(v);
      }
    },
    true
  );

  /* Enter on keyup too: some builds listen on keyup — swallow it so the app
     never fires its own send after ours already ran. */
  document.addEventListener(
    'keyup',
    function (e) {
      if (!active() || e.target !== inp) return;
      if (e.key === 'Enter') {
        e.stopImmediatePropagation();
        e.preventDefault();
      }
    },
    true
  );
})();
