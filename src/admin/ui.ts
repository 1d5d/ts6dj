export const appCss = `
:root { color-scheme: dark; --bg: #111418; --panel: #181c22; --border: #2a313c; --text: #e6e9ee; --muted: #8b93a1; --accent: #4f9cf9; --ok: #3fb950; --warn: #d29922; --bad: #f85149; }
* { box-sizing: border-box; }
body { margin: 0; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.hidden { display: none !important; }
.muted { color: var(--muted); }
.error { color: var(--bad); min-height: 1.2em; margin: 8px 0 0; }
.grow { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.m-0 { margin: 0; }
.mt-8 { margin: 8px 0 0; }
.mb-8 { margin-bottom: 8px; }
.mb-10 { margin-bottom: 10px; }
.row-tight { gap: 4px; }
.restart-pass { width: 160px; }

.login { min-height: 100vh; display: flex; align-items: center; justify-content: center; }
.login form { width: 320px; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 24px; display: flex; flex-direction: column; gap: 10px; }
.login h1 { margin: 0; font-size: 22px; }
input, select, button { font: inherit; color: var(--text); background: #0d1014; border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; }
button { background: #232a34; cursor: pointer; }
button:hover:not(:disabled) { border-color: var(--accent); }
button:disabled { opacity: 0.45; cursor: default; }
input[type="checkbox"] { width: 16px; height: 16px; padding: 0; }

header { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 12px 18px; background: var(--panel); border-bottom: 1px solid var(--border); position: sticky; top: 0; z-index: 5; }
header h1 { margin: 0; font-size: 18px; }
.pill { padding: 2px 10px; border-radius: 999px; font-size: 12px; border: 1px solid var(--border); }
.pill.ok { color: var(--ok); border-color: #2c5a33; }
.pill.bad { color: var(--bad); border-color: #6b2a27; }
.np { flex: 1; min-width: 200px; display: flex; align-items: center; gap: 10px; }
.np-text { min-width: 0; flex: 1; }
.np-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.np-meta { color: var(--muted); font-size: 12px; }
.thumb { width: 96px; height: 54px; object-fit: cover; border-radius: 4px; background: #0b0d10; flex: none; display: block; }
.np-thumb { width: 80px; height: 45px; }
.thumb-queue { width: 64px; height: 36px; }
.q-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
.transport { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.vol-ctrl { display: flex; align-items: center; gap: 4px; }
.vol-ctrl input[type="number"] { width: 64px; text-align: center; padding: 6px 4px; }
.vol-ctrl #vol-step { width: 48px; }
.vol-ctrl button { padding: 6px 9px; }
.vol-unit { color: var(--muted); font-size: 12px; }
.vol-step-label { color: var(--muted); font-size: 12px; display: flex; align-items: center; gap: 4px; margin-left: 4px; }

nav { display: flex; gap: 4px; padding: 10px 18px 0; border-bottom: 1px solid var(--border); background: var(--panel); }
.tab-btn { border-bottom-left-radius: 0; border-bottom-right-radius: 0; border-bottom: none; background: transparent; padding: 8px 14px; }
.tab-btn.active { background: var(--bg); border-color: var(--border); border-bottom: 1px solid var(--bg); margin-bottom: -1px; color: var(--accent); }

main { padding: 18px; max-width: 1200px; margin: 0 auto; }
section.tab { display: flex; flex-direction: column; gap: 16px; }
.card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px; }
.card h2 { margin: 0 0 10px; font-size: 15px; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); vertical-align: middle; }
th { color: var(--muted); font-weight: 500; font-size: 12px; }
.actions { white-space: nowrap; }
.actions button { padding: 2px 8px; margin-right: 4px; }
.disabled-row td { opacity: 0.55; }
.test-cell { font-size: 12px; color: var(--muted); max-width: 280px; overflow-wrap: anywhere; }

.search-row { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--border); }
.search-row:last-child { border-bottom: none; }

#logs { height: 60vh; overflow: auto; background: #0b0d10; border: 1px solid var(--border); border-radius: 8px; padding: 10px; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
.log-line.warn { color: var(--warn); }
.log-line.error { color: var(--bad); }
.log-ts { color: var(--muted); }

.status-grid { display: grid; grid-template-columns: max-content 1fr; gap: 8px 18px; }
.status-grid .k { color: var(--muted); }
.status-grid .v { overflow-wrap: anywhere; }
.avatar-layout { display: flex; gap: 18px; align-items: flex-start; flex-wrap: wrap; }
.avatar-preview-box { width: 220px; height: 220px; border: 1px solid var(--border); border-radius: 10px; background: repeating-conic-gradient(#1c2128 0% 25%, #15191f 0% 50%) 50% / 20px 20px; display: flex; align-items: center; justify-content: center; overflow: hidden; flex: none; }
.avatar-preview { width: 100%; height: 100%; object-fit: contain; display: block; }
.avatar-side { display: flex; flex-direction: column; gap: 10px; min-width: 220px; }
.avatar-side p { margin: 0; }
.avatar-mode-label { display: flex; align-items: center; gap: 8px; color: var(--muted); }
.avatar-error { color: var(--bad); min-height: 0; margin: 0; overflow-wrap: anywhere; }
`;

export const appHtml = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ts6dj · админ-панель</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
<div id="login" class="login hidden">
  <form id="login-form">
    <h1>ts6dj</h1>
    <p class="muted m-0">Вход в админ-панель</p>
    <input id="login-user" autocomplete="username" placeholder="Логин" required>
    <input id="login-pass" type="password" autocomplete="current-password" placeholder="Пароль" required>
    <button type="submit">Войти</button>
    <p id="login-error" class="error"></p>
  </form>
</div>

<div id="app" class="hidden">
  <header>
    <h1>ts6dj</h1>
    <span id="ts-status" class="pill bad">TeamSpeak: …</span>
    <div class="np">
      <img id="np-thumb" class="thumb np-thumb hidden" alt="" loading="lazy" decoding="async">
      <div class="np-text">
        <div id="np-title" class="np-title">—</div>
        <div id="np-meta" class="np-meta"></div>
      </div>
    </div>
    <div class="transport">
      <button id="btn-pause" title="Пауза">⏸</button>
      <button id="btn-resume" title="Продолжить" class="hidden">▶</button>
      <button id="btn-skip" title="Следующий">⏭</button>
      <button id="btn-stop" title="Стоп и очистить очередь">⏹</button>
      <div class="vol-ctrl" title="Громкость">
        <button id="vol-minus" type="button" title="Уменьшить громкость">−</button>
        <input id="vol" type="number" min="0" max="150" step="1" title="Громкость" aria-label="Громкость">
        <span class="vol-unit">%</span>
        <button id="vol-plus" type="button" title="Увеличить громкость">+</button>
        <label class="vol-step-label" title="Шаг изменения громкости">шаг
          <input id="vol-step" type="number" min="1" max="100" step="1" value="5" aria-label="Шаг изменения громкости">
        </label>
      </div>
      <label class="row row-tight"><input id="radio" type="checkbox"> радио</label>
      <button id="logout-btn" title="Выйти">Выйти</button>
    </div>
  </header>

  <nav>
    <button class="tab-btn active" data-tab="queue">Очередь</button>
    <button class="tab-btn" data-tab="logs">Логи</button>
    <button class="tab-btn" data-tab="players">Конфигурации</button>
    <button class="tab-btn" data-tab="status">Статус</button>
  </nav>

  <main>
    <section id="tab-queue" class="tab">
      <div class="card">
        <h2>Добавить трек</h2>
        <form id="add-form" class="row">
          <input id="add-input" class="grow" placeholder="Ссылка YouTube, плейлист или запрос" required>
          <select id="add-mode">
            <option value="normal">В очередь</option>
            <option value="next">Следующим</option>
            <option value="now">Сейчас</option>
          </select>
          <button type="submit">Добавить</button>
        </form>
        <p id="add-status" class="muted mt-8"></p>
      </div>
      <div class="card">
        <h2>Поиск</h2>
        <form id="search-form" class="row">
          <input id="search-input" class="grow" placeholder="Запрос для поиска на YouTube">
          <button type="submit">Найти</button>
        </form>
        <p id="search-status" class="muted mt-8"></p>
        <div id="search-results"></div>
      </div>
      <div class="card">
        <h2>Очередь <span id="queue-count" class="muted"></span></h2>
        <div class="row mb-8">
          <button id="clear-queue">Очистить очередь</button>
        </div>
        <table>
          <thead><tr><th>#</th><th>Трек</th><th>Длительность</th><th>Запросил</th><th></th></tr></thead>
          <tbody id="queue-body"></tbody>
        </table>
      </div>
    </section>

    <section id="tab-logs" class="tab hidden">
      <div class="card">
        <div class="row mb-10">
          <h2 class="grow m-0">Логи</h2>
          <label class="row row-tight"><input id="log-follow" type="checkbox" checked> следовать</label>
          <button id="log-refresh">Обновить</button>
        </div>
        <div id="logs"></div>
      </div>
    </section>

    <section id="tab-players" class="tab hidden">
      <div class="card">
        <h2>Пул конфигураций YouTube</h2>
        <div class="row mb-10">
          <button id="players-reset-all">Сбросить все breaker</button>
          <button id="players-refresh">Обновить</button>
        </div>
        <table>
          <thead><tr><th>Кандидат</th><th>Клиент</th><th>adctx</th><th>Вкл</th><th>Breaker</th><th>Действия</th><th>Тест</th></tr></thead>
          <tbody id="players-body"></tbody>
        </table>
      </div>
    </section>

    <section id="tab-status" class="tab hidden">
      <div class="card">
        <h2>Статус</h2>
        <div id="status-grid" class="status-grid"></div>
      </div>
      <div class="card">
        <h2>Аватарка</h2>
        <div class="avatar-layout">
          <div class="avatar-preview-box">
            <img id="avatar-preview" class="avatar-preview hidden" alt="Превью аватарки">
            <span id="avatar-empty" class="muted">Нет превью</span>
          </div>
          <div class="avatar-side">
            <label class="avatar-mode-label">Режим обработки
              <select id="avatar-mode">
                <option value="stretch">Растянуть</option>
                <option value="crop">Кадр</option>
                <option value="contain">Вся картинка</option>
                <option value="ring">По кругу</option>
              </select>
            </label>
            <p id="avatar-meta" class="muted"></p>
            <p id="avatar-status" class="muted"></p>
            <p id="avatar-error" class="avatar-error"></p>
          </div>
        </div>
      </div>
      <div class="card">
        <h2>Обслуживание</h2>
        <div class="row">
          <button id="cache-clear">Очистить кэш треков</button>
          <input id="restart-pass" class="restart-pass" type="password" autocomplete="current-password" placeholder="Пароль для перезапуска" aria-label="Пароль для перезапуска">
          <button id="restart-btn">Перезапустить бота</button>
        </div>
        <p id="maintenance-status" class="muted mt-8"></p>
      </div>
    </section>
  </main>
</div>
<script src="/app.js"></script>
</body>
</html>
`;

export const appJs = `'use strict';
(function () {
  var state = {
    data: null,
    tab: 'queue',
    searchResults: [],
    logs: [],
    lastLogId: 0,
    sse: null,
    players: [],
    testTasks: {},
    avatarBusy: false,
    avatarNotice: null,
    timer: null
  };
  function $(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function thumbUrl(id) {
    return '/api/thumb/' + encodeURIComponent(id);
  }
  function safeHref(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    try {
      var u = new URL(raw, window.location.origin);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      return u.href;
    } catch (e) { return ''; }
  }
  function safeInt(v) {
    var n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }
  function thumbHtml(id, cls) {
    if (!id) return '';
    return '<img class="thumb ' + cls + '" src="' + esc(thumbUrl(id)) + '" alt="" loading="lazy" decoding="async">';
  }
  function setThumb(img, id) {
    if (!id) {
      img.classList.add('hidden');
      img.removeAttribute('src');
      img.removeAttribute('data-id');
      img.removeAttribute('data-failed');
      return;
    }
    if (img.getAttribute('data-id') === id) {
      if (img.getAttribute('data-failed') !== '1') img.classList.remove('hidden');
      return;
    }
    img.setAttribute('data-id', id);
    img.removeAttribute('data-failed');
    img.classList.remove('hidden');
    img.src = thumbUrl(id);
  }
  document.addEventListener('error', function (ev) {
    var img = ev.target;
    if (img && img.tagName === 'IMG' && img.classList && img.classList.contains('thumb')) {
      img.setAttribute('data-failed', '1');
      img.classList.add('hidden');
    }
  }, true);
  function fmtDuration(sec) {
    if (sec == null || !isFinite(sec)) return '?:??';
    sec = Math.max(0, Math.floor(sec));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    var tail = (s < 10 ? '0' : '') + s;
    if (h > 0) return h + ':' + (m < 10 ? '0' : '') + m + ':' + tail;
    return m + ':' + tail;
  }
  function fmtBytes(n) {
    if (n == null) return '—';
    var units = ['Б', 'КБ', 'МБ', 'ГБ'];
    var i = 0, v = n;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return (i === 0 ? v : v.toFixed(1)) + ' ' + units[i];
  }
  function fmtUptime(sec) {
    var d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
    return (d > 0 ? d + ' д ' : '') + (h > 0 ? h + ' ч ' : '') + m + ' мин';
  }

  function api(method, path, body) {
    var opts = { method: method, headers: {} };
    if (method !== 'GET') {
      opts.headers['Content-Type'] = 'application/json';
      opts.headers['X-Requested-With'] = 'ts6dj-admin';
    }
    if (body !== undefined) opts.body = JSON.stringify(body);
    return fetch(path, opts).then(function (res) {
      if (res.status === 401) { showLogin(); throw new Error('unauthorized'); }
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      });
    });
  }

  function showLogin() {
    state.session = (state.session || 0) + 1;
    clearInterval(state.timer);
    state.timer = null;
    state.logs = [];
    state.lastLogId = 0;
    state.data = null;
    renderLogs();
    stopSse();
    $('app').classList.add('hidden');
    $('login').classList.remove('hidden');
  }
  function showApp() {
    if (!state.timer) state.timer = setInterval(function () {
      if (!document.hidden) refresh();
    }, 3000);
    $('login').classList.add('hidden');
    $('app').classList.remove('hidden');
  }

  // ---------- Состояние / шапка ----------
  function refresh() {
    if (state.pending) return state.pending;
    var session = state.session;
    state.pending = api('GET', '/api/state').then(function (data) {
      if (session !== state.session) return;
      state.data = data;
      renderHeader();
      renderQueue();
      renderStatus();
      $('ts-status').removeAttribute('title');
    }).catch(function () {
      $('ts-status').textContent = 'Данные устарели';
    }).finally(function () { state.pending = null; });
    return state.pending;
  }
  function renderHeader() {
    var d = state.data;
    if (!d) return;
    var status = $('ts-status');
    status.textContent = d.connected ? 'TeamSpeak: подключён' : 'TeamSpeak: нет связи';
    status.className = 'pill ' + (d.connected ? 'ok' : 'bad');
    var np = d.nowPlaying;
    if (np) {
      $('np-title').textContent = np.title;
      $('np-meta').textContent = (np.positionLabel || '') + ' · запросил ' + np.requestedBy;
      setThumb($('np-thumb'), np.id);
    } else {
      $('np-title').textContent = d.state === 'loading' ? 'Загрузка…' : 'Ничего не играет';
      $('np-meta').textContent = d.state ? ('состояние: ' + d.state) : 'бот не подключён';
      setThumb($('np-thumb'), null);
    }
    var volInput = $('vol');
    volInput.max = d.volumeMax;
    if (document.activeElement !== volInput) {
      volInput.value = d.volume == null ? '' : d.volume;
    }
    volInput.disabled = d.volume == null;
    $('vol-minus').disabled = d.volume == null;
    $('vol-plus').disabled = d.volume == null;
    $('radio').checked = !!d.radioEnabled;
    $('radio').disabled = d.radioEnabled == null;
    $('btn-pause').classList.toggle('hidden', d.state === 'paused');
    $('btn-resume').classList.toggle('hidden', d.state !== 'paused');
  }
  function control(body, after) {
    return api('POST', '/api/player', body).then(function () { return refresh(); }).then(function () { if (after) after(); }).catch(function (err) { alert(err.message); });
  }

  // ---------- Очередь ----------
  function renderQueue() {
    var d = state.data;
    if (!d) return;
    $('queue-count').textContent = d.queue.length + ' / ' + d.queueMax;
    $('clear-queue').disabled = d.queue.length === 0;
    if (d.queue.length === 0) {
      $('queue-body').innerHTML = '<tr><td colspan="5" class="muted">Очередь пуста</td></tr>';
      return;
    }
    $('queue-body').innerHTML = d.queue.map(function (q) {
      var href = safeHref(q.webpageUrl);
      var title = href
        ? '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + esc(q.title) + '</a>'
        : esc(q.title);
      var pos = safeInt(q.position);
      return '<tr><td>' + pos + '</td><td><div class="q-title">' + thumbHtml(q.id, 'thumb-queue') + '<span class="grow">' + title + '</span></div></td><td>' + fmtDuration(q.durationSec) + '</td><td>' + esc(q.requestedBy) + '</td>' +
        '<td class="actions">' +
        '<button data-act="up" data-pos="' + pos + '" title="Выше"' + (pos <= 1 ? ' disabled' : '') + '>↑</button>' +
        '<button data-act="down" data-pos="' + pos + '" title="Ниже"' + (pos >= d.queue.length ? ' disabled' : '') + '>↓</button>' +
        '<button data-act="remove" data-pos="' + pos + '" title="Удалить">✕</button>' +
        '</td></tr>';
    }).join('');
  }
  $('queue-body').addEventListener('click', function (ev) {
    var btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-act');
    var pos = parseInt(btn.getAttribute('data-pos'), 10);
    var version = state.data.queueVersion;
    var req;
    if (act === 'up') req = api('POST', '/api/queue/move', { version: version, from: pos, to: pos - 1 });
    else if (act === 'down') req = api('POST', '/api/queue/move', { version: version, from: pos, to: pos + 1 });
    else req = api('POST', '/api/queue/remove', { version: version, position: pos });
    req.then(refresh).catch(function (err) { alert(err.message); });
  });
  $('clear-queue').addEventListener('click', function () {
    if (!confirm('Очистить очередь? Текущий трек продолжится.')) return;
    api('POST', '/api/queue/clear', { version: state.data.queueVersion }).then(refresh).catch(function (err) { alert(err.message); });
  });
  $('add-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var input = $('add-input');
    var source = input.value.trim();
    if (!source) return;
    var mode = $('add-mode').value;
    $('add-status').textContent = 'Добавляю… (скачивание может занять несколько секунд)';
    api('POST', '/api/queue/add', { source: source, mode: mode }).then(function (res) {
      $('add-status').textContent = 'Добавлено треков: ' + (res.added || 0) + (res.started ? ' (запущен первый)' : '') + (res.skipped ? ' · не поместилось: ' + res.skipped : '');
      input.value = '';
      return refresh();
    }).catch(function (err) { $('add-status').textContent = 'Ошибка: ' + err.message; });
  });

  function renderSearch() {
    if (state.searchResults.length === 0) { $('search-results').innerHTML = ''; return; }
    $('search-results').innerHTML = state.searchResults.map(function (t, i) {
      return '<div class="search-row">' + thumbHtml(t.id, 'thumb-search') + '<span class="grow">' + esc(t.title) + ' <span class="muted">[' + fmtDuration(t.durationSec) + ']</span></span>' +
        '<button data-sact="normal" data-i="' + safeInt(i) + '">В очередь</button>' +
        '<button data-sact="next" data-i="' + safeInt(i) + '">Следующим</button>' +
        '<button data-sact="now" data-i="' + safeInt(i) + '">Сейчас</button></div>';
    }).join('');
  }
  $('search-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var q = $('search-input').value.trim();
    if (!q) return;
    $('search-status').textContent = 'Ищу…';
    api('GET', '/api/search?q=' + encodeURIComponent(q)).then(function (data) {
      state.searchResults = data.results || [];
      $('search-status').textContent = state.searchResults.length === 0 ? 'Ничего не найдено' : 'Результаты:';
      renderSearch();
    }).catch(function (err) { $('search-status').textContent = 'Ошибка: ' + err.message; });
  });
  $('search-results').addEventListener('click', function (ev) {
    var btn = ev.target.closest('button[data-sact]');
    if (!btn) return;
    var track = state.searchResults[parseInt(btn.getAttribute('data-i'), 10)];
    if (!track) return;
    var mode = btn.getAttribute('data-sact');
    btn.disabled = true;
    api('POST', '/api/queue/add', { track: track, mode: mode }).then(function () {
      $('search-status').textContent = 'Добавлено: ' + track.title;
      return refresh();
    }).catch(function (err) { $('search-status').textContent = 'Ошибка: ' + err.message; }).finally(function () { btn.disabled = false; });
  });

  // ---------- Логи ----------
  function renderLogs() {
    var el = $('logs');
    el.innerHTML = state.logs.map(function (l) {
      return '<div class="log-line ' + esc(l.level) + '"><span class="log-ts">' + esc(String(l.ts).slice(11, 19)) + '</span> ' + esc(l.text) + '</div>';
    }).join('');
    if ($('log-follow').checked) el.scrollTop = el.scrollHeight;
  }
  function stopSse() {
    if (state.sse) { state.sse.close(); state.sse = null; }
  }
  function openSse() {
    stopSse();
    var es = new EventSource('/api/logs/stream?since=' + state.lastLogId + '&generation=' + state.generation);
    es.onmessage = function (ev) {
      try {
        var line = JSON.parse(ev.data);
        if (state.sse !== es) return;
        var generation = ev.lastEventId.split(':')[0];
        if (generation !== state.generation) {
          state.logs = [];
          state.lastLogId = 0;
          state.generation = generation;
        }
        if (line.id <= state.lastLogId) return;
        state.logs.push(line);
        if (state.logs.length > 2000) state.logs.splice(0, state.logs.length - 2000);
        state.lastLogId = line.id;
        if (!state.logFrame) state.logFrame = requestAnimationFrame(function () {
          state.logFrame = null;
          renderLogs();
        });
      } catch (e) { /* ignore malformed */ }
    };
    state.sse = es;
  }
  function loadLogs() {
    var session = state.session;
    api('GET', '/api/logs').then(function (data) {
      if (session !== state.session) return;
      state.generation = data.generation;
      state.logs = data.lines || [];
      state.lastLogId = state.logs.length ? state.logs[state.logs.length - 1].id : 0;
      renderLogs();
      openSse();
    }).catch(function () {});
  }
  $('log-refresh').addEventListener('click', loadLogs);

  // ---------- Пул конфигураций ----------
  function renderPlayers() {
    if (state.players.length === 0) {
      $('players-body').innerHTML = '<tr><td colspan="7" class="muted">Загрузка…</td></tr>';
      return;
    }
    $('players-body').innerHTML = state.players.map(function (p, i) {
      var breaker = p.open
        ? 'открыт до ' + new Date(p.openUntil).toLocaleTimeString('ru-RU')
        : (p.failures > 0 ? 'отказов: ' + p.failures : 'ok');
      return '<tr class="' + (p.enabled ? '' : 'disabled-row') + '">' +
        '<td><b>' + esc(p.id) + '</b></td>' +
        '<td>' + esc(p.client) + '</td>' +
        '<td>' + (p.adPlaybackContext ? 'да' : 'нет') + '</td>' +
        '<td><input type="checkbox" data-pact="toggle" data-id="' + esc(p.id) + '"' + (p.enabled ? ' checked' : '') + '></td>' +
        '<td>' + esc(breaker) + '</td>' +
        '<td class="actions">' +
        '<button data-pact="up" data-id="' + esc(p.id) + '"' + (i === 0 ? ' disabled' : '') + '>↑</button>' +
        '<button data-pact="down" data-id="' + esc(p.id) + '"' + (i === state.players.length - 1 ? ' disabled' : '') + '>↓</button>' +
        '<button data-pact="reset" data-id="' + esc(p.id) + '">Сброс</button>' +
        '<button data-pact="test" data-id="' + esc(p.id) + '">Тест</button>' +
        '</td>' +
        '<td class="test-cell">' + esc(state.testTasks[p.id] || '') + '</td>' +
        '</tr>';
    }).join('');
  }
  function loadPlayers() {
    return api('GET', '/api/players').then(function (data) {
      state.players = data.candidates || [];
      renderPlayers();
    }).catch(function () {});
  }
  function pollTest(id, taskId) {
    api('GET', '/api/players/test/' + encodeURIComponent(taskId)).then(function (data) {
      if (data.status === 'running') {
        setTimeout(function () { pollTest(id, taskId); }, 500);
        return;
      }
      var r = data.result || {};
      state.testTasks[id] = (r.ok ? 'OK' : 'ошибка') + ' · ' + r.ms + ' мс · ' + (r.detail || '');
      renderPlayers();
    }).catch(function (err) {
      state.testTasks[id] = 'ошибка: ' + err.message;
      renderPlayers();
    });
  }
  $('players-body').addEventListener('click', function (ev) {
    var el = ev.target.closest('[data-pact]');
    if (!el) return;
    var act = el.getAttribute('data-pact');
    var id = el.getAttribute('data-id');
    if (act === 'toggle') {
      var enabled = el.checked;
      api('POST', '/api/players', { action: 'toggle', id: id, enabled: enabled }).then(function (data) {
        state.players = data.candidates || [];
        renderPlayers();
      }).catch(function (err) { alert(err.message); loadPlayers(); });
    } else if (act === 'reset') {
      api('POST', '/api/players', { action: 'reset', id: id }).then(function (data) {
        state.players = data.candidates || [];
        renderPlayers();
      }).catch(function (err) { alert(err.message); });
    } else if (act === 'test') {
      state.testTasks[id] = 'тест…';
      renderPlayers();
      api('POST', '/api/players', { action: 'test', id: id }).then(function (data) {
        pollTest(id, data.taskId);
      }).catch(function (err) { state.testTasks[id] = 'ошибка: ' + err.message; renderPlayers(); });
    } else if (act === 'up' || act === 'down') {
      var ids = state.players.map(function (p) { return p.id; });
      var index = ids.indexOf(id);
      var other = act === 'up' ? index - 1 : index + 1;
      if (index < 0 || other < 0 || other >= ids.length) return;
      var tmp = ids[index]; ids[index] = ids[other]; ids[other] = tmp;
      api('POST', '/api/players', { action: 'order', ids: ids }).then(function (data) {
        state.players = data.candidates || [];
        renderPlayers();
      }).catch(function (err) { alert(err.message); });
    }
  });
  $('players-refresh').addEventListener('click', loadPlayers);
  $('players-reset-all').addEventListener('click', function () {
    api('POST', '/api/players', { action: 'reset' }).then(function (data) {
      state.players = data.candidates || [];
      renderPlayers();
    }).catch(function (err) { alert(err.message); });
  });

  // ---------- Статус / обслуживание ----------
  function renderStatus() {
    var d = state.data;
    if (!d) return;
    var rows = [
      ['TeamSpeak', d.ts.host + ' · канал «' + d.ts.channel + '» · ник ' + d.ts.nickname],
      ['Подключение', d.connected ? 'подключён' : 'нет связи'],
      ['Uptime', fmtUptime(d.uptimeSec)],
      ['Плеер', d.state || '—'],
      ['Громкость', d.volume == null ? '—' : d.volume + '% (макс ' + d.volumeMax + '%)'],
      ['Радио', d.radioEnabled == null ? '—' : (d.radioEnabled ? 'включено' : 'выключено')],
      ['Кэш треков', d.cache ? (d.cache.files + ' файлов · ' + fmtBytes(d.cache.bytes) + ' из ' + fmtBytes(d.cache.maxBytes)) : '—'],
      ['Воркеры yt-dlp', d.ytdlp.workers.alive + '/' + d.ytdlp.workers.size + ' запущено · ' + d.ytdlp.workers.busy + ' занято · ' + d.ytdlp.workers.queued + ' в очереди'],
      ['Cookies yt-dlp', d.ytdlp.cookies ? 'заданы' : 'не заданы'],
      ['PO provider', d.ytdlp.potBaseUrl || '—'],
      ['Логи', d.log.buffered + ' строк в буфере' + (d.log.file ? ' · файл: ' + d.log.file : ' · файл не задан')]
    ];
    $('status-grid').innerHTML = rows.map(function (r) {
      return '<div class="k">' + esc(r[0]) + '</div><div class="v">' + esc(r[1]) + '</div>';
    }).join('');
    $('cache-clear').disabled = !d.cache;
    renderAvatar(d);
  }
  function avatarModeLabel(mode) {
    var labels = { stretch: 'Растянуть', crop: 'Кадр', contain: 'Вся картинка', ring: 'По кругу' };
    return labels[mode] || mode || '—';
  }
  function renderAvatar(d) {
    var av = d.avatar || {};
    var modeSelect = $('avatar-mode');
    if (document.activeElement !== modeSelect && av.mode) modeSelect.value = av.mode;
    modeSelect.disabled = !av.vinylEnabled || state.avatarBusy;
    if (!state.avatarBusy && !state.avatarNotice) {
      var statusText = '';
      if (!av.vinylEnabled) {
        statusText = 'vinyl-preview не настроен или отключён (VINYL_PREVIEW_URL / AVATAR_VINYL_ENABLED)';
      } else if (av.nowPlayingEnabled === false) {
        statusText = 'Превью трека выключено (AVATAR_NOW_PLAYING=false) — используется стандартная аватарка';
      } else if (av.vinylStatus === 'ok') {
        statusText = 'vinyl-preview доступен';
      } else if (av.vinylStatus === 'unavailable') {
        statusText = 'vinyl-preview недоступен — используется обычное превью трека';
      } else {
        statusText = 'vinyl-preview: статус ещё не проверен';
      }
      $('avatar-status').textContent = statusText;
    }
    if (!state.avatarBusy) {
      $('avatar-error').textContent = state.avatarNotice || (av.lastError ? 'Последняя ошибка: ' + av.lastError : '');
    }
    var img = $('avatar-preview');
    var empty = $('avatar-empty');
    if (av.preview) {
      var src = '/api/avatar/preview?v=' + encodeURIComponent(av.preview.version);
      if (img.getAttribute('data-src') !== src) {
        img.setAttribute('data-src', src);
        img.src = src;
      }
      img.classList.remove('hidden');
      empty.classList.add('hidden');
      var source = av.preview.source === 'vinyl' ? 'пластинка' : (av.preview.source === 'default' ? 'стандартная' : 'обычное превью');
      var meta = source;
      if (av.preview.mode) meta += ' · режим: ' + avatarModeLabel(av.preview.mode);
      meta += ' · ' + fmtBytes(av.preview.bytes);
      $('avatar-meta').textContent = meta;
    } else {
      img.classList.add('hidden');
      img.removeAttribute('src');
      img.removeAttribute('data-src');
      empty.classList.remove('hidden');
      empty.textContent = d.nowPlaying ? 'Готовлю превью…' : 'Стандартная аватарка';
      $('avatar-meta').textContent = '';
    }
  }
  $('avatar-mode').addEventListener('change', function () {
    var mode = $('avatar-mode').value;
    state.avatarBusy = true;
    state.avatarNotice = null;
    $('avatar-mode').disabled = true;
    $('avatar-status').textContent = 'Применяю…';
    $('avatar-error').textContent = '';
    api('POST', '/api/avatar/mode', { mode: mode }).then(function (res) {
      if (state.data && state.data.avatar) state.data.avatar.mode = res.mode;
      if (res.warning) state.avatarNotice = 'Режим сохранён, но: ' + res.warning;
      return refresh().then(function () {
        $('avatar-status').textContent = res.warning ? 'Режим сохранён' : 'Режим применён';
      });
    }).catch(function (err) {
      state.avatarNotice = 'Ошибка: ' + err.message;
      return refresh().then(function () {
        $('avatar-status').textContent = 'Режим не применён';
      });
    }).finally(function () {
      state.avatarBusy = false;
      if (state.data && state.data.avatar) $('avatar-mode').disabled = !state.data.avatar.vinylEnabled;
      if (state.avatarNotice) $('avatar-error').textContent = state.avatarNotice;
    });
  });
  $('cache-clear').addEventListener('click', function () {
    if (!confirm('Очистить кэш треков? Текущий трек не будет удалён.')) return;
    api('POST', '/api/cache/clear').then(function (res) {
      $('maintenance-status').textContent = 'Удалено файлов: ' + res.removed + ', освобождено ' + fmtBytes(res.freedBytes);
      return refresh();
    }).catch(function (err) { $('maintenance-status').textContent = 'Ошибка: ' + err.message; });
  });
  $('restart-btn').addEventListener('click', function () {
    var passInput = $('restart-pass');
    var password = passInput.value;
    if (!password) { $('maintenance-status').textContent = 'Введите пароль для перезапуска'; passInput.focus(); return; }
    if (!confirm('Перезапустить бота? Процесс завершится; если он запущен в Docker с restart-политикой, контейнер поднимется заново.')) return;
    api('POST', '/api/bot/restart', { password: password }).then(function () {
      passInput.value = '';
      $('maintenance-status').textContent = 'Перезапуск…';
    }).catch(function (err) { $('maintenance-status').textContent = 'Ошибка: ' + err.message; });
  });

  // ---------- Табы ----------
  function switchTab(tab) {
    state.tab = tab;
    Array.prototype.forEach.call(document.querySelectorAll('.tab-btn'), function (b) {
      b.classList.toggle('active', b.getAttribute('data-tab') === tab);
    });
    Array.prototype.forEach.call(document.querySelectorAll('section.tab'), function (p) {
      p.classList.toggle('hidden', p.id !== 'tab-' + tab);
    });
    if (tab === 'logs') loadLogs(); else stopSse();
    if (tab === 'players') loadPlayers();
    refresh();
  }
  Array.prototype.forEach.call(document.querySelectorAll('.tab-btn'), function (btn) {
    btn.addEventListener('click', function () { switchTab(btn.getAttribute('data-tab')); });
  });

  // ---------- Привязки ----------
  $('login-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    $('login-error').textContent = '';
    fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ts6dj-admin' },
      body: JSON.stringify({ user: $('login-user').value, password: $('login-pass').value })
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      });
    }).then(function () {
      $('login-pass').value = '';
      showApp();
      refresh();
      if (state.tab === 'logs') loadLogs();
      if (state.tab === 'players') loadPlayers();
    }).catch(function (err) { $('login-error').textContent = err.message; });
  });
  $('logout-btn').addEventListener('click', function () {
    api('POST', '/api/logout').catch(function () {}).then(showLogin);
  });
  $('btn-pause').addEventListener('click', function () { control({ action: 'pause' }); });
  $('btn-resume').addEventListener('click', function () { control({ action: 'resume' }); });
  $('btn-skip').addEventListener('click', function () { control({ action: 'skip' }); });
  $('btn-stop').addEventListener('click', function () {
    if (!confirm('Остановить воспроизведение и очистить очередь?')) return;
    control({ action: 'stop' });
  });
  function volStep() {
    var raw = parseInt($('vol-step').value, 10);
    if (!isFinite(raw) || raw < 1) return 5;
    return Math.min(raw, 100);
  }
  function normalizeVolStep() {
    var step = volStep();
    $('vol-step').value = step;
    try { localStorage.setItem('ts6dj-vol-step', String(step)); } catch (e) { /* ignore */ }
  }
  function applyVolume(value) {
    var d = state.data;
    var max = d && d.volumeMax != null ? d.volumeMax : 150;
    var next = Math.round(Number(value));
    if (!isFinite(next)) {
      if (d && d.volume != null) $('vol').value = d.volume;
      return;
    }
    next = Math.max(0, Math.min(max, next));
    $('vol').value = next;
    control({ volume: next });
  }
  function changeVolume(delta) {
    var current = parseInt($('vol').value, 10);
    if (!isFinite(current)) current = state.data && state.data.volume != null ? state.data.volume : 0;
    applyVolume(current + delta);
  }
  $('vol-minus').addEventListener('click', function () { changeVolume(-volStep()); });
  $('vol-plus').addEventListener('click', function () { changeVolume(volStep()); });
  $('vol').addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      applyVolume($('vol').value);
    }
  });
  $('vol').addEventListener('change', function () { applyVolume($('vol').value); });
  $('vol-step').addEventListener('change', normalizeVolStep);
  try {
    var savedStep = parseInt(localStorage.getItem('ts6dj-vol-step') || '', 10);
    if (isFinite(savedStep) && savedStep >= 1) $('vol-step').value = Math.min(savedStep, 100);
  } catch (e) { /* ignore */ }
  $('radio').addEventListener('change', function () {
    control({ radio: $('radio').checked });
  });

  // ---------- Старт ----------
  showLogin();
  api('GET', '/api/state').then(function (data) {
    state.data = data;
    showApp();
    renderHeader();
    renderQueue();
    renderStatus();
  }).catch(function () {});
})();
`;
