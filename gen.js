/**
 * OrbitAi media studio — adds Image / Video mode buttons to the TOP of the
 * type bar (footer .bar) of the OrbitAi chat UI (SVG icons, no emoji).
 *
 * - Chat mode: EVERY plain-chat message is routed through the OrbitAi
 *   gateway (POST /chat/completions with the visitor's sk-orbit key) —
 *   the app's direct-to-provider pipeline is bypassed entirely.
 * - Image / Video mode: Enter or the send button is intercepted (capture phase)
 *   and the prompt is sent to the OrbitAi gateway instead:
 *       POST {base}/images/generations   (sync, returns image)
 *       POST {base}/videos  ->  poll GET {base}/videos/:id  ->  content bytes
 * - The generation model is the one picked in the SITE'S OWN model picker
 *   (#modelBtn span.fn — the 47-model list): the vendor is mapped to its
 *   media engine on the provider (GPT -> GPT-Image, Gemini -> image/Veo,
 *   Grok -> Grok Imagine, Qwen -> Qwen Image, default -> Seedream/Seedance).
 *   Models that cannot render (Claude, DeepSeek, ...) fall back to the house
 *   engine and the caption says so.
 * - Auth: the visitor's own sk-orbit key (minted at /keys/), stored in
 *   localStorage under orbit_user_key. The provider key never reaches the browser.
 * - Base URL: localStorage orbit_api_base (shared with /keys/) or same-origin /api/v1.
 */
(function () {
  'use strict';

  console.log('[orbit] gen.js v14 active — routed chat + trimmed history');

  var LS_KEY = 'orbit_user_key';
  var LS_BASE = 'orbit_api_base';
  var LS_MEDIA = 'orbit_media_token'; // 24h poll token from anonymous trials
  var mode = 'chat';
  var busy = false;
  var pendingJob = null; // {type:'media'|'analyze'|'chat', text, mode/resume} waiting for a key
  var chatHistory = []; // [{role, content}] — sent with every gateway chat call

  function apiBase() {
    var b = (localStorage.getItem(LS_BASE) || '').replace(/\/+$/, '');
    return b || location.origin + '/api/v1';
  }
  function key() {
    return localStorage.getItem(LS_KEY) || '';
  }
  function mediaToken() {
    return localStorage.getItem(LS_MEDIA) || '';
  }
  /** Auth for generation/polling: sk-orbit key if we have one, else the
   *  anonymous media token (polls only — new generations consume server trials). */
  function mediaHeaders() {
    var h = { 'content-type': 'application/json' };
    if (key()) h.authorization = 'Bearer ' + key();
    else if (mediaToken()) h['x-media-token'] = mediaToken();
    return h;
  }
  function sleep(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  }

  /* ---------- SVG icons (site style: stroke=currentColor, round caps) ---------- */
  var ICON = {
    chat:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    image:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>',
    video:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="14" height="14" rx="2"/><path d="m16 9 6-3v12l-6-3"/></svg>',
    alert:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>',
    eye:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
  };

  /* ---------- inject styles ---------- */
  var css = document.createElement('style');
  css.textContent = [
    '.genrow{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:0 0 8px}',
    '.gb{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:none;color:var(--mut);',
    'border-radius:99px;padding:4px 13px;font:500 13px \'Geist\',system-ui,sans-serif;cursor:pointer;',
    'line-height:1.45;transition:background .2s,color .2s,border-color .2s}',
    '.gb svg{flex:none;width:14px;height:14px}',
    '.gb:hover{color:var(--fg);border-color:var(--mut)}',
    '.gb.on{background:var(--fg);color:var(--bg);border-color:var(--fg)}',
    '.gstatus{color:var(--mut);font-size:14.5px}',
    '.gstatus svg{vertical-align:-3px;margin-right:4px}',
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
        '<p id="genKm">Free media trials are used up for today. Paste an ' +
        '<code>sk-orbit-…</code> key to keep going — it stays in this browser only.</p>' +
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
        var job = pendingJob; // grab BEFORE closeKeyModal() clears it
        pendingJob = null;
        closeKeyModal();
        if (job && job.type === 'chat') {
          runChat(job.text, job.resume);
        } else if (job && job.type === 'analyze') {
          var f = attachedImages(); // files kept in the input until success
          if (f.length) runAnalyze(job.text, f);
        } else if (job) {
          runGeneration(job.text, job.mode);
        }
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
    pendingJob = null;
  }

  /* ---------- type-bar buttons ---------- */
  var bar = document.querySelector('footer .bar');
  if (!bar) return;
  var inp = document.getElementById('inp');
  var chatEl = document.getElementById('chat');

  var row = document.createElement('div');
  row.className = 'genrow';
  row.innerHTML =
    '<button type="button" class="gb on" data-m="chat">' + ICON.chat + 'Chat</button>' +
    '<button type="button" class="gb" data-m="image">' + ICON.image + 'Image</button>' +
    '<button type="button" class="gb" data-m="video">' + ICON.video + 'Video</button>';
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
    if (m !== 'chat') ensureEngines(kindOf(m)).catch(function () {}); // warm the engine list
  }

  for (var i = 0; i < btns.length; i++) {
    (function (b) {
      b.addEventListener('click', function (e) {
        e.stopPropagation();
        setMode(b.dataset.m);
      });
    })(btns[i]);
  }

  /* ---------- the site's chosen model (#modelBtn span.fn) ---------- */
  function siteModelName() {
    var b = document.getElementById('modelBtn');
    if (!b) return 'OrbitAi';
    var s = b.querySelector('span.fn') || b.querySelector('span');
    var t = s ? (s.textContent || '').trim() : '';
    return t || 'OrbitAi';
  }

  /* ---------- media engines: vendor -> provider model slug ---------- */
  var VENDORS = [
    { re: /gpt|openai/i, v: 'openai' },
    { re: /claude|anthropic/i, v: 'anthropic' },
    { re: /gemini|google|gemma/i, v: 'google' },
    { re: /grok|x\.?\s?ai/i, v: 'xai' },
    { re: /qwen/i, v: 'qwen' },
    {
      re: /deepseek|kimi|moonshot|glm|z\.?\s?ai|zhipu|mistral|ministral|meta|llama|muse/i,
      v: 'other',
    },
  ];
  var KW = {
    images: {
      openai: ['gpt-image', 'dall-e'],
      google: ['gemini', 'imagen'],
      xai: ['grok'],
      qwen: ['qwen'],
      house: ['seedream'],
    },
    videos: { google: ['veo'], xai: ['grok'], house: ['seedance'] },
  };
  var HOUSE = { images: 'bytedance-seed/seedream-4.5', videos: 'bytedance-seed/seedance-2' };

  function vendorOf(name) {
    for (var i = 0; i < VENDORS.length; i++) if (VENDORS[i].re.test(name)) return VENDORS[i].v;
    return 'house';
  }
  function canRender(v, kind) {
    if (v === 'house') return true;
    if (kind === 'images') return v === 'openai' || v === 'google' || v === 'xai' || v === 'qwen';
    return v === 'google' || v === 'xai';
  }
  function matchIn(list, kws) {
    for (var i = 0; i < list.length; i++) {
      for (var j = 0; j < kws.length; j++) {
        if (list[i].indexOf(kws[j]) !== -1) return list[i];
      }
    }
    return '';
  }
  function resolveEngine(kind, siteModel, list) {
    var v = vendorOf(siteModel);
    var engine = matchIn(list, KW[kind][v] || []) || matchIn(list, KW[kind].house) || HOUSE[kind];
    var ok = canRender(v, kind);
    var cap = ok
      ? 'via ' + engine
      : siteModel + ' can\u2019t make ' + (kind === 'images' ? 'images' : 'videos') +
        ' \u2014 using ' + engine.split('/').pop();
    return { engine: engine, cap: cap };
  }

  /* ---------- engine lists (cached per kind+key) ---------- */
  var engCache = {};
  function ensureEngines(kind) {
    var k = key();
    var c = engCache[kind];
    if (c && c.key === k && c.list && c.list.length) return Promise.resolve(c.list);
    var h = {}; // model lists are public — send the key only if we have one
    if (k) h.authorization = 'Bearer ' + k;
    return fetch(apiBase() + '/' + kind + '/models', { headers: h })
      .then(function (r) {
        if (r.status === 401) {
          localStorage.removeItem(LS_KEY);
          throw { http: 401, body: '' };
        }
        if (!r.ok) throw { transient: true };
        return r.json();
      })
      .then(function (j) {
        var list = (Array.isArray(j) ? j : (j && (j.data || j.models)) || [])
          .map(function (m) {
            return typeof m === 'string' ? m : m && (m.id || m.name);
          })
          .filter(Boolean);
        engCache[kind] = { key: k, list: list };
        return list;
      })
      .catch(function (e) {
        if (e && e.http) throw e; // auth problems propagate
        engCache[kind] = { key: k, list: [] }; // network hiccup -> curated fallback later
        return [];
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
  function who(txt, label, iconSvg) {
    var w = document.createElement('div');
    w.className = 'who';
    if (iconSvg) w.insertAdjacentHTML('beforeend', iconSvg);
    w.appendChild(document.createTextNode(label));
    txt.appendChild(w);
  }

  /* ---------- generation flows ---------- */
  function fail(status, message) {
    status.className = 'gstatus gerr';
    status.innerHTML = '';
    status.insertAdjacentHTML('beforeend', ICON.alert);
    status.appendChild(document.createTextNode(' ' + message));
    scrollDown();
  }

  function apiFail(status, http, body) {
    var msg = 'Request failed (HTTP ' + http + ')';
    try {
      var j = JSON.parse(body);
      if (j && j.error && j.error.message) msg = j.error.message;
    } catch (e) {
      /* not JSON */
    }
    if (http === 401 || http === 403) {
      if (key()) localStorage.removeItem(LS_KEY);
      fail(status, msg);
      openKeyModal(msg); // trial exhausted or bad key — server says which
      return;
    }
    fail(status, msg);
  }

  function genImage(eng, prompt, txt, status) {
    return fetch(apiBase() + '/images/generations', {
      method: 'POST',
      headers: mediaHeaders(),
      body: JSON.stringify({ model: eng.engine, prompt: prompt }),
    }).then(function (r) {
      return r.text().then(function (t) {
        if (!r.ok) throw { http: r.status, body: t };
        var j;
        try {
          j = JSON.parse(t);
        } catch (e) {
          throw { http: 200, body: t };
        }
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
        cap.textContent = eng.cap;
        if (d.url) {
          var a = document.createElement('a');
          a.href = url;
          a.target = '_blank';
          a.rel = 'noopener';
          a.textContent = ' ↗ open full size';
          cap.appendChild(a);
        }
        txt.appendChild(cap);
        scrollDown();
      });
    });
  }

  function pollVideo(id, status, n) {
    if (n > 72) return Promise.reject(new Error('Timed out after ~6 minutes.'));
    return sleep(5000).then(function () {
      return fetch(apiBase() + '/videos/' + encodeURIComponent(id), {
        headers: mediaHeaders(),
      }).then(function (r) {
        return r.text().then(function (t) {
          if (!r.ok) throw { http: r.status, body: t };
          var j = JSON.parse(t);
          if (j.status === 'completed') {
            var signed = j.urls && j.urls[0];
            if (signed) return signed;
            return fetch(apiBase() + '/videos/' + encodeURIComponent(id) + '/content', {
              headers: mediaHeaders(),
            }).then(function (c) {
              if (!c.ok) {
                return c.text().then(function (tt) {
                  throw { http: c.status, body: tt };
                });
              }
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
          return pollVideo(id, status, n + 1);
        });
      });
    });
  }

  function genVideo(eng, prompt, txt, status) {
    return fetch(apiBase() + '/videos', {
      method: 'POST',
      headers: mediaHeaders(),
      body: JSON.stringify({ model: eng.engine, prompt: prompt }),
    })
      .then(function (r) {
        return r.text().then(function (t) {
          if (!r.ok) throw { http: r.status, body: t };
          var j;
          try {
            j = JSON.parse(t);
          } catch (e) {
            throw { http: 200, body: t };
          }
          if (!j.id) throw { http: 200, body: t };
          if (j.media_token) localStorage.setItem(LS_MEDIA, j.media_token); // poll without a key
          return pollVideo(j.id, status, 0);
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
        cap.textContent = eng.cap;
        txt.appendChild(cap);
        scrollDown();
      });
  }

  function runGeneration(prompt, forcedMode) {
    if (busy) return;
    var uiMode = forcedMode || mode; // 'image' | 'video' (labels, icons)
    var kind = kindOf(uiMode); // 'images' | 'videos' (gateway resources)
    busy = true;
    var done = function () {
      busy = false;
    };
    var siteModel = siteModelName();
    addUserBubble(prompt);
    var txt = addMsg();
    who(
      txt,
      (uiMode === 'image' ? 'Image' : 'Video') + ' · ' + siteModel,
      uiMode === 'image' ? ICON.image : ICON.video
    );
    var status = document.createElement('div');
    status.className = 'gstatus';
    status.textContent =
      uiMode === 'image' ? 'Generating image…' : 'Generating video… (takes a minute or two)';
    txt.appendChild(status);
    scrollDown();

    ensureEngines(kind)
      .then(function (list) {
        return resolveEngine(kind, siteModel, list);
      })
      .then(function (eng) {
        return uiMode === 'image' ? genImage(eng, prompt, txt, status) : genVideo(eng, prompt, txt, status);
      })
      .then(done, function (e) {
        if (e && e.http) {
          if (e.http === 401 || e.http === 403) {
            pendingJob = { type: 'media', text: prompt, mode: uiMode }; // resume after key save
          }
          apiFail(status, e.http, e.body);
        } else {
          fail(status, e && e.message ? e.message : String(e));
        }
        done();
      });
  }

  /* ---------- routed chat: EVERY plain message goes through our gateway ---------- */
  function slugifySiteModel(name) {
    var s = String(name || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return s === 'orbitai' ? 'orbitai-default' : s;
  }

  /** Oldest-first trim so the payload stays under Groq's free ITPM (7k
   *  tokens ≈ 28k chars): keep the most recent turns, never drop the
   *  current message, and don't start the list on an orphaned reply. */
  function trimmedHistory() {
    var h = chatHistory.slice();
    var budget = 16000; // chars ≈ 4k tokens — comfortable margin under 7k ITPM
    var size = function (a) {
      var n = 0;
      for (var i = 0; i < a.length; i++) n += String(a[i].content || '').length;
      return n;
    };
    while (h.length > 1 && size(h) > budget) h.shift();
    if (h.length > 1 && h[0].role !== 'user') h.shift(); // orphaned assistant turn
    return h;
  }

  function runChat(text, resume) {
    if (busy) return;
    if (!key()) {
      // chat rides the visitor's own sk-orbit key — the provider key never reaches the browser
      pendingJob = { type: 'chat', text: text, resume: !!resume };
      openKeyModal(
        'Chat now runs through your OrbitAi key. Paste an sk-orbit-… key to continue — it stays in this browser only.'
      );
      return;
    }
    busy = true;
    var done = function () {
      busy = false;
    };
    var siteModel = siteModelName();
    if (!resume) addUserBubble(text);
    chatHistory.push({ role: 'user', content: text });
    var txt = addMsg();
    who(txt, 'Chat · ' + siteModel, ICON.chat);
    var status = document.createElement('div');
    status.className = 'gstatus';
    status.textContent = 'Thinking…';
    txt.appendChild(status);
    scrollDown();

    fetch(apiBase() + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key() },
      body: JSON.stringify({
        model: 'orbit/' + slugifySiteModel(siteModel),
        messages: trimmedHistory(),
      }),
    })
      .then(function (r) {
        return r.text().then(function (t) {
          if (!r.ok) throw { http: r.status, body: t };
          var j;
          try {
            j = JSON.parse(t);
          } catch (e) {
            throw { http: 200, body: t };
          }
          var reply = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
          if (!reply) throw { http: 200, body: t };
          status.remove();
          chatHistory.push({ role: 'assistant', content: reply });
          var p = document.createElement('p');
          p.textContent = reply;
          txt.appendChild(p);
          var cap = document.createElement('div');
          cap.className = 'gcap';
          cap.textContent = 'via ' + (j.model || siteModel);
          txt.appendChild(cap);
          scrollDown();
        });
      })
      .then(done, function (e) {
        chatHistory.pop(); // drop the unanswered user turn — a retry resends it
        if (e && e.http) {
          if (e.http === 401 || e.http === 403) {
            pendingJob = { type: 'chat', text: text, resume: true }; // bubble already on screen
          }
          apiFail(status, e.http, e.body);
        } else {
          fail(status, e && e.message ? e.message : String(e));
        }
        done();
      });
  }

  // If the site clears the chat (new conversation), start our history over too.
  try {
    if (chatEl) {
      new MutationObserver(function () {
        if (!chatEl.querySelector('.msg')) chatHistory = [];
      }).observe(chatEl, { childList: true });
    }
  } catch (e) {
    /* no MutationObserver (old browsers/tests) */
  }

  /* ---------- chat-mode hooks: attached images + generation intent ---------- */
  function attachedImages() {
    var f = document.getElementById('file');
    if (!f || !f.files || !f.files.length) return [];
    var out = [];
    for (var i = 0; i < f.files.length && out.length < 3; i++) {
      if (/^image\//.test(f.files[i].type || '')) out.push(f.files[i]);
    }
    return out;
  }

  function looksLikeQuestion(t) {
    return (
      t.indexOf('?') !== -1 ||
      /^\s*(how|what|why|when|where|who|which|explain|tell|describe|difference|is|are|do|does|did|can|could|would|should)\b/i.test(
        t
      )
    );
  }

  /** 'image' | 'video' | null — is this chat message asking to GENERATE media? */
  function detectIntent(t) {
    t = String(t || '').trim();
    if (!t || t.length > 600) return null;
    if (looksLikeQuestion(t)) {
      // keep direct imperatives: "Can you generate an image of a cat?"
      if (
        !/^\s*(can|could|would|will|please|just)?\s*(you\s+)?(generate|create|make|draw|give me|show me)\b/i.test(
          t
        )
      )
        return null;
    }
    // Never hijack text-output requests ("create a python script",
    // "generate dinosaur facts") unless they also name a visual.
    var TEXT_NOUNS = /\b(?:story|stories|poem|poems|essay|script|scripts|code|program|programs|app|song|lyrics|plot|novel|article|blog|email|reply|response|answer|list|plan|outline|summary|report|document|tutorial|guide|recipe|steps|facts|question|quiz)\b/i;
    var VISUAL_HINT = /\b(?:image|images|picture|photo|art|sprite|voxel|wallpaper|logo|poster|illustration|drawing|portrait|thumbnail|icon|avatar|meme|sketch|texture|scene)\b/i;
    if (TEXT_NOUNS.test(t) && !VISUAL_HINT.test(t)) return null;

    var verb = '(?:generate|create|make|draw|design|render|paint|produce|want|give me|show me)';
    var IMG_NOUN =
      '(?:image|images|picture|pictures|photo|photos|pic|pics|art|artwork|wallpaper|logo|poster|illustration|drawing|avatar|icon|banner|meme|sprite|sprites|voxel|voxels|texture|textures|sketch|sketches|portrait|scene|scenes|sticker|stickers|thumbnail|thumbnails|fanart|fan art|concept art|emblem)';
    var VID_NOUN = '(?:video|videos|clip|clips|animation|animations|movie|reel|footage)';
    var img = new RegExp(verb + '[^.!?\\n]{0,60}' + IMG_NOUN, 'i');
    var vid = new RegExp(verb + '[^.!?\\n]{0,60}' + VID_NOUN, 'i');
    if (img.test(t) || /\b(?:text[ -]to[ -]image|txt2img|dall[ -]?e)\b/i.test(t)) return 'image';
    if (vid.test(t) || /\b(?:text[ -]to[ -]video|t2v|sora)\b/i.test(t)) return 'video';
    // "sketch a dragon" / "draw me a castle" — visual verb + article
    if (/\b(?:draw|render|sketch|animate)\s+(?:me\s+)?(?:a|an|the|some|my)\b/i.test(t)) {
      return 'image';
    }
    // "generate a voxel dinosaur" — generation verb + article + visual subject
    var SUBJECT =
      '(?:dinosaur|dino|dragon|creature|monster|beast|robot|mecha|landscape|skyline|castle|warrior|knight|samurai|pirate|animal|demon|zombie|alien|spaceship|sunset|mountain)';
    var subj = new RegExp(
      '\\b(?:generate|create|make|draw|design|render|paint)\\b[^.!?\\n]{0,40}\\b(?:a|an|the|my|some)\\s+' +
        SUBJECT,
      'i'
    );
    if (subj.test(t)) return 'image';
    return null;
  }

  /** Downscale to <=1024px JPEG (keeps payloads small for /v1/analyze). */
  function fileToDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onerror = function () {
        reject(new Error('Could not read the attached image.'));
      };
      fr.onload = function () {
        var original = fr.result;
        var img = new Image();
        var settled = false;
        var finish = function (v) {
          if (settled) return;
          settled = true;
          resolve(v);
        };
        img.onerror = function () {
          finish(original);
        };
        img.onload = function () {
          try {
            var max = 1024;
            var w = img.width || 0;
            var h = img.height || 0;
            if (!w || !h) return finish(original);
            var scale = Math.min(1, max / Math.max(w, h));
            if (scale === 1 && String(original).length < 900000) return finish(original);
            var c = document.createElement('canvas');
            c.width = Math.round(w * scale);
            c.height = Math.round(h * scale);
            var ctx = c.getContext('2d');
            if (!ctx) return finish(original);
            ctx.drawImage(img, 0, 0, c.width, c.height);
            finish(c.toDataURL('image/jpeg', 0.8));
          } catch (err) {
            finish(original);
          }
        };
        img.src = original;
      };
      fr.readAsDataURL(file);
    });
  }

  function consumeInput() {
    var v = (inp.value || '').trim();
    inp.value = '';
    if (inp.dispatchEvent) inp.dispatchEvent(new Event('input', { bubbles: true }));
    return v;
  }

  /** Image analysis via POST /v1/analyze (free trials / keys, vision model). */
  function runAnalyze(text, files) {
    if (busy || !files || !files.length) return;
    busy = true;
    var done = function () {
      busy = false;
    };
    var siteModel = siteModelName();
    var prompt = (text || '').trim();
    addUserBubble(prompt || 'Analyze this image');
    var txt = addMsg();
    who(txt, 'Analyze · ' + siteModel, ICON.eye);
    var status = document.createElement('div');
    status.className = 'gstatus';
    status.textContent = 'Analyzing image…';
    txt.appendChild(status);
    scrollDown();

    Promise.all(files.map(fileToDataUrl))
      .then(function (imgs) {
        return fetch(apiBase() + '/analyze', {
          method: 'POST',
          headers: mediaHeaders(),
          body: JSON.stringify({ prompt: prompt, images: imgs, vendor: siteModel }),
        });
      })
      .then(function (r) {
        return r.text().then(function (t) {
          if (!r.ok) throw { http: r.status, body: t };
          var j;
          try {
            j = JSON.parse(t);
          } catch (e) {
            throw { http: 200, body: t };
          }
          if (!j.reply) throw { http: 200, body: t };
          // success — clear the attach input so the app doesn't resend it
          var fi = document.getElementById('file');
          if (fi) {
            try {
              fi.value = '';
            } catch (e) {
              /* read-only in tests */
            }
          }
          var at = document.getElementById('attached');
          if (at) at.hidden = true;
          status.remove();
          var p = document.createElement('p');
          p.textContent = j.reply;
          txt.appendChild(p);
          var cap = document.createElement('div');
          cap.className = 'gcap';
          cap.textContent = 'via ' + (j.model || 'vision model');
          txt.appendChild(cap);
          scrollDown();
        });
      })
      .then(done, function (e) {
        if (e && e.http) {
          if (e.http === 401 || e.http === 403) pendingJob = { type: 'analyze', text: text };
          apiFail(status, e.http, e.body);
        } else {
          fail(status, e && e.message ? e.message : String(e));
        }
        done();
      });
  }

  /* ---------- intercept: gen modes always; chat mode on intent/attach ---------- */
  function active() {
    return mode !== 'chat';
  }

  var swallowEnter = false;

  document.addEventListener(
    'keydown',
    function (e) {
      if (e.target !== inp || e.key !== 'Enter' || e.shiftKey || e.isComposing) return;

      if (active()) {
        e.stopImmediatePropagation();
        e.preventDefault();
        var v = (inp.value || '').trim();
        if (!v || busy) return;
        runGeneration(consumeInput());
        return;
      }

      // chat mode: attached images / generation intent / PLAIN CHAT — all ours
      var cv = (inp.value || '').trim();
      var files = attachedImages();
      var intent = files.length ? null : detectIntent(cv);
      if (!files.length && !intent) {
        if (!cv) return; // empty: nothing to send
        e.stopImmediatePropagation();
        e.preventDefault();
        if (busy) return;
        swallowEnter = true;
        var plain = consumeInput();
        if (plain) runChat(plain);
        return;
      }
      e.stopImmediatePropagation();
      e.preventDefault();
      if (busy) return;
      var text = consumeInput();
      swallowEnter = true;
      if (files.length) runAnalyze(text, files);
      else runGeneration(text, intent);
    },
    true
  );

  document.addEventListener(
    'click',
    function (e) {
      var t = e.target;
      if (!t || !t.closest || !t.closest('#send')) return;

      if (active()) {
        e.stopImmediatePropagation();
        e.preventDefault();
        if (busy) return;
        if (!(inp.value || '').trim()) return;
        runGeneration(consumeInput());
        return;
      }

      var cv = (inp.value || '').trim();
      var files = attachedImages();
      var intent = files.length ? null : detectIntent(cv);
      if (!files.length && !intent) {
        if (!cv) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        if (busy) return;
        var plain = consumeInput();
        if (plain) runChat(plain);
        return;
      }
      e.stopImmediatePropagation();
      e.preventDefault();
      if (busy) return;
      var text = consumeInput();
      if (files.length) runAnalyze(text, files);
      else runGeneration(text, intent);
    },
    true
  );

  /* Enter on keyup too: swallow it in gen modes always, and in chat mode only
     when we already consumed that Enter — the app must never double-send. */
  document.addEventListener(
    'keyup',
    function (e) {
      if (e.target !== inp || e.key !== 'Enter') return;
      if (active()) {
        e.stopImmediatePropagation();
        e.preventDefault();
        return;
      }
      if (swallowEnter) {
        e.stopImmediatePropagation();
        e.preventDefault();
        swallowEnter = false;
      }
    },
    true
  );
})();
