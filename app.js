(() => {
  'use strict';

  const API = 'https://robrunstatus.com/api';
  // robrunstatus.com asks API users to cache and keep to one request a minute.
  const MIN_GAP = 60_000;
  const STATUS_TTL = 5 * 60_000; // their status data itself updates every 5 minutes
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const LIFETIME = 7 * DAY;
  const RAID_WINDOW = HOUR; // robrunstatus shows "raid under way" for the hour after the 7-day mark

  const KEY = { servers: 'rrw.servers', status: 'rrw.status', last: 'rrw.lastRequest' };

  const $ = (sel) => document.querySelector(sel);
  const load = (k, fallback) => {
    try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; }
  };
  const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

  /** @type {{id:string, src:'api'|'list'|'manual', state:'queued'|'ok'|'unknown', name?:string, type?:string, opened?:number, wipe?:number, exact?:boolean, note?:string}[]} */
  let servers = load(KEY.servers, []);
  /** @type {{data:any, fetched:number, error?:string} | null} */
  let status = load(KEY.status, null);
  /** Full server list from robrunwiki.net (servers.json, built by server.mjs locally or the GitHub workflow online): rows are [id, stateName, openedUnixSeconds, , , , type]. */
  let list = null;
  let listById = new Map();
  let listError = null;

  // ---------- formatting ----------

  const dateFmt = new Intl.DateTimeFormat(undefined, {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  });
  const fmtWhen = (ts) => dateFmt.format(ts);
  const shortFmt = new Intl.DateTimeFormat(undefined, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const fmtShort = (ts) => shortFmt.format(ts); // phone layout, under the countdown
  const fmtUtc = (ts) => new Date(ts).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

  function fmtDur(ms) {
    const total = Math.max(0, Math.floor(Math.abs(ms) / 1000));
    const d = Math.floor(total / 86400);
    const h = Math.floor((total % 86400) / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (d) return `${d}d ${h}h ${m}m`;
    if (h) return `${h}h ${m}m`;
    return `${m}m ${String(s).padStart(2, '0')}s`;
  }

  function fmtAgo(ts, now) {
    const ms = now - ts;
    return ms < MINUTE ? 'just now' : `${fmtDur(ms).replace(/ \d+s$/, '')} ago`;
  }

  // ---------- time zones (EU slot is fixed UTC; East US slot follows New York clocks incl. DST) ----------

  function tzParts(ts, timeZone) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(ts);
    const p = Object.fromEntries(parts.map((x) => [x.type, Number(x.value)]));
    return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second };
  }

  function zonedToUtc(y, mo, d, h, mi, timeZone) {
    const target = Date.UTC(y, mo - 1, d, h, mi);
    let guess = target;
    for (let i = 0; i < 2; i++) {
      const p = tzParts(guess, timeZone);
      guess += target - Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
    }
    return guess;
  }

  function nextDaily(hour, minute, timeZone, now) {
    const p = tzParts(now, timeZone);
    const t = zonedToUtc(p.y, p.mo, p.d, hour, minute, timeZone);
    if (t > now) return t;
    const next = new Date(Date.UTC(p.y, p.mo - 1, p.d + 1));
    return zonedToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), hour, minute, timeZone);
  }

  // ---------- server IDs ----------

  /** Accepts "EU-0 4893", "eu-0 4893", "EU 4893", "us0 3310"; returns canonical "EU-0 4893" or null. */
  function normalizeId(raw) {
    const m = raw.trim().replace(/\s+/g, ' ').match(/^(eu|us)(?:[- ]?0)?[- ]?(\d{3,5})$/i);
    return m ? `${m[1].toUpperCase()}-0 ${m[2]}` : null;
  }

  const regionOf = (id) => (/^US/i.test(id) ? 'East US' : /^EU/i.test(id) ? 'EU' : '—');
  const findServer = (id) => servers.find((s) => s.id.toLowerCase() === id.toLowerCase());

  function wipeState(wipe, now) {
    if (now >= wipe + RAID_WINDOW) return { label: 'Wiped', cls: 'pill-muted', done: true };
    if (now >= wipe) return { label: 'Federal Raid under way', cls: 'pill-bad', done: true };
    if (wipe - now <= DAY) return { label: 'Wipes within 24h', cls: 'pill-warn', done: false };
    return { label: 'Live', cls: 'pill-ok', done: false };
  }

  // ---------- rate-limited API access ----------

  let pumpTimer = 0;

  function schedulePump(delay) {
    clearTimeout(pumpTimer);
    pumpTimer = setTimeout(pump, Math.max(0, delay));
  }

  async function pump() {
    const now = Date.now();
    const wait = load(KEY.last, 0) + MIN_GAP - now;
    if (wait > 0) return schedulePump(wait);

    const queued = servers.find((s) => s.state === 'queued');
    const statusDue = !status || now - status.fetched >= STATUS_TTL;
    if (!queued && !statusDue) return schedulePump(status.fetched + STATUS_TTL - now);

    save(KEY.last, now); // shared across tabs, so several open tabs don't multiply requests
    try {
      if (queued) await lookup(queued);
      else await refreshStatus();
    } finally {
      schedulePump(MIN_GAP);
    }
  }

  async function getJson(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function refreshStatus() {
    try {
      status = { data: await getJson(`${API}/status.json`), fetched: Date.now() };
    } catch (err) {
      // Keep the last good data on screen, but retry at the normal pace.
      status = { ...(status ?? { data: null }), fetched: Date.now(), error: err.message };
    }
    save(KEY.status, status);
    renderStatus();
  }

  async function lookup(server) {
    try {
      const j = await getJson(`${API}/server-estimate?id=${encodeURIComponent(server.id)}`);
      if (j.known) {
        Object.assign(server, {
          id: j.id, state: 'ok', opened: j.opened_ms, wipe: j.next_wipe_ms, exact: j.exact !== false, note: undefined,
        });
      } else {
        Object.assign(server, { state: 'unknown', note: 'Not tracked by robrunstatus yet' });
        showMsg(`${server.id} isn't tracked yet. Enter its lifetime under "Server not tracked?" instead.`, true);
        $('#manual').open = true;
        $('#manual-id').value = server.id;
      }
    } catch (err) {
      server.note = `Lookup failed (${err.message}); retrying`;
    }
    saveServers();
    renderServers();
  }

  // ---------- rendering ----------

  function showMsg(text, isError = false) {
    const el = $('#form-msg');
    el.textContent = text;
    el.classList.toggle('error', isError);
  }

  function statusPillClass(s) {
    const key = `${s.cls} ${s.state}`.toLowerCase();
    if (/\bok\b|operational/.test(key)) return 'pill-ok';
    if (/maint|warn|degraded|partial/.test(key)) return 'pill-warn';
    return 'pill-bad';
  }

  function renderStatus() {
    const box = $('#status');
    const d = status?.data;
    box.replaceChildren();
    if (!d) {
      box.innerHTML = `<span class="pill pill-muted">${status?.error ? 'Status unavailable' : 'Loading…'}</span>`;
      return;
    }
    const pill = document.createElement('span');
    pill.className = `pill ${statusPillClass(d.status)}`;
    pill.textContent = d.status.label;
    const phrase = document.createElement('span');
    phrase.className = 'big';
    phrase.textContent = d.status.phrase || d.status.label;
    box.append(pill, phrase);

    const stat = (label, value) => {
      const el = document.createElement('span');
      el.className = 'stat';
      el.innerHTML = '<b></b><span class="small muted"></span>';
      el.firstChild.textContent = value;
      el.lastChild.textContent = label;
      return el;
    };
    box.append(
      stat('players on Steam now', d.players.toLocaleString()),
      stat('24h peak', d.peak24h.toLocaleString()),
    );
    if (d.status.note) box.append(stat('note', d.status.note));
    tick();
  }

  function cell(text, className) {
    const td = document.createElement('td');
    if (className) td.className = className;
    td.textContent = text;
    return td;
  }

  function renderServers() {
    const tbody = $('#servers tbody');
    const now = Date.now();
    const rank = (s) => {
      if (s.state === 'ok') return wipeState(s.wipe, now).done ? 2 : 0;
      return s.state === 'queued' ? 1 : 3;
    };
    const sorted = [...servers].sort((a, b) => rank(a) - rank(b) || (a.wipe ?? 0) - (b.wipe ?? 0));

    tbody.replaceChildren(...sorted.map((s) => {
      const tr = document.createElement('tr');
      tr.dataset.id = s.id;

      const name = cell(s.id);
      if (s.state === 'ok' && (s.src === 'manual' || !s.exact)) {
        name.textContent += ' ≈';
        name.title = s.src === 'manual'
          ? 'Calculated from the lifetime you entered (± a minute)'
          : 'Estimated by robrunstatus';
      }
      if (s.name) {
        const sub = document.createElement('span');
        sub.className = 'sub';
        sub.textContent = [s.name, TYPE_LABEL[s.type]].filter(Boolean).join(' · ');
        name.append(sub);
      }
      tr.append(name, cell(regionOf(s.id)));

      if (s.state === 'ok') {
        const when = cell(fmtWhen(s.wipe), 'num');
        when.title = fmtUtc(s.wipe);
        const until = cell('', 'num until');
        until.innerHTML = '<span class="cd"></span><span class="sub mobile-only"></span>';
        until.lastChild.textContent = fmtShort(s.wipe);
        tr.append(cell('', 'num lifetime'), when, until);
      } else {
        tr.append(cell('—'), cell('—'), cell('—'));
      }

      const st = document.createElement('td');
      st.innerHTML = '<span class="pill"></span>';
      tr.append(st);

      const actions = document.createElement('td');
      actions.className = 'actions';
      if (s.state === 'ok') {
        const ics = document.createElement('button');
        ics.className = 'link';
        ics.type = 'button';
        ics.textContent = '📅';
        ics.title = 'Add the wipe to your calendar (.ics, reminder 1 hour before)';
        ics.addEventListener('click', () => downloadIcs(s));
        actions.append(ics);
      }
      const del = document.createElement('button');
      del.className = 'link';
      del.type = 'button';
      del.textContent = '✕';
      del.title = 'Remove';
      del.addEventListener('click', () => {
        servers = servers.filter((x) => x !== s);
        saveServers();
        renderServers();
      });
      actions.append(del);
      tr.append(actions);
      return tr;
    }));

    $('#servers').hidden = servers.length === 0;
    $('#servers-empty').hidden = servers.length !== 0;
    updateTrackButtons();
    tick();
  }

  function tick() {
    const now = Date.now();

    for (const [region, at] of [['eu', nextDaily(17, 0, 'UTC', now)], ['us', nextDaily(20, 0, 'America/New_York', now)]]) {
      const when = $(`#fresh-${region}-when`);
      when.textContent = fmtWhen(at);
      when.title = fmtUtc(at);
      $(`#fresh-${region}-in`).textContent = `in ${fmtDur(at - now)}`;
    }

    if (status?.data) {
      const d = status.data;
      const next = Math.max(status.fetched + STATUS_TTL, load(KEY.last, 0) + MIN_GAP);
      const parts = [
        `${d.status.label} since ${fmtWhen(Date.parse(d.status.since))}`,
        `data from ${fmtAgo(Date.parse(d.ts), now)}`,
        `next check in ${fmtDur(next - now)}`,
      ];
      if (d.stale) parts.push('robrunstatus marks this data as stale');
      if (status.error) parts.push(`last refresh failed (${status.error})`);
      $('#status-meta').textContent = parts.join(' · ');
    }

    const queued = servers.filter((s) => s.state === 'queued');
    const nextSlot = load(KEY.last, 0) + MIN_GAP;
    let soonest = null;

    for (const tr of document.querySelectorAll('#servers tbody tr')) {
      const s = findServer(tr.dataset.id);
      if (!s) continue;
      const pill = tr.querySelector('.pill');
      if (s.state === 'ok') {
        const w = wipeState(s.wipe, now);
        tr.classList.toggle('done', w.done);
        tr.querySelector('.lifetime').textContent = fmtDur(Math.min(now, s.wipe) - s.opened);
        tr.querySelector('.until .cd').textContent = now < s.wipe ? fmtDur(s.wipe - now) : fmtAgo(s.wipe, now);
        pill.className = `pill ${w.cls}`;
        pill.textContent = w.label;
        if (!w.done && (!soonest || s.wipe < soonest.wipe)) soonest = s;
      } else if (s.state === 'queued') {
        const eta = Math.max(0, nextSlot + queued.indexOf(s) * MIN_GAP - now);
        pill.className = 'pill pill-muted';
        pill.textContent = s.note ?? (eta < 1000 ? 'Looking up…' : `Looking up in ${Math.ceil(eta / 1000)}s`);
      } else {
        pill.className = 'pill pill-muted';
        pill.textContent = s.note ?? 'Unknown';
      }
    }

    document.title = soonest
      ? `${soonest.id} wipes in ${fmtDur(soonest.wipe - now)} · ROB RUN`
      : 'ROB RUN servers & wipes';
  }

  // ---------- calendar export ----------

  function downloadIcs(s) {
    const stamp = (ts) => new Date(ts).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//robrun-wipes//EN',
      'BEGIN:VEVENT',
      `UID:${s.id.replace(/\s/g, '')}-${s.wipe}@robrun-wipes`,
      `DTSTAMP:${stamp(Date.now())}`,
      `DTSTART:${stamp(s.wipe)}`,
      `DTEND:${stamp(s.wipe + RAID_WINDOW)}`,
      `SUMMARY:ROB RUN Federal Raid (wipe): ${s.id}`,
      'DESCRIPTION:Server reaches 7 days of lifetime and wipes. Times from robrunstatus.com.',
      'BEGIN:VALARM',
      'TRIGGER:-PT1H',
      'ACTION:DISPLAY',
      `DESCRIPTION:ROB RUN ${s.id} wipes in 1 hour`,
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR',
    ];
    const blob = new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/calendar' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `robrun-wipe-${s.id.replace(/\s/g, '_')}.ics`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // ---------- forms ----------

  function saveServers() {
    save(KEY.servers, servers);
  }

  $('#add-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#add-id');
    const id = normalizeId(input.value);
    if (!id) return showMsg('Use the ID as the game shows it, e.g. EU-0 4893 or US-0 3310.', true);
    if (findServer(id)) return showMsg(`${id} is already in your list.`, true);
    const row = listById.get(id.toLowerCase());
    servers.push(row ? fromRow(row) : { id, src: 'api', state: 'queued' });
    saveServers();
    input.value = '';
    showMsg(row ? `Added ${id}: wipes ${fmtWhen(row[2] * 1000 + LIFETIME)}.` : `Added ${id}.`);
    renderServers();
    if (!row) pump();
  });

  $('#manual-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const d = Number($('#manual-d').value);
    const h = Number($('#manual-h').value);
    const m = Number($('#manual-m').value);
    const lifetime = d * DAY + h * HOUR + m * MINUTE;
    if (![d, h, m].every(Number.isInteger) || d < 0 || h < 0 || h > 23 || m < 0 || m > 59 || lifetime >= LIFETIME) {
      return showMsg('Lifetime must be under 7 days (days 0–6, hours 0–23, minutes 0–59).', true);
    }
    const raw = $('#manual-id').value.trim();
    const id = normalizeId(raw) ?? (raw || `Server ${servers.length + 1}`);
    const existing = findServer(id);
    if (existing && existing.state !== 'unknown') return showMsg(`${id} is already in your list.`, true);
    if (existing) servers = servers.filter((x) => x !== existing);

    const opened = Date.now() - lifetime;
    servers.push({ id, src: 'manual', state: 'ok', opened, wipe: opened + LIFETIME, exact: false });
    saveServers();
    $('#manual-form').reset();
    showMsg(`Added ${id}: wipes ${fmtWhen(opened + LIFETIME)}.`);
    renderServers();
  });

  // ---------- full server list (robrunwiki.net, via servers.json) ----------

  const LIST_POLL = 5 * 60_000; // cheap: servers.json is local (server.mjs caches 10 min) or a static file on GitHub Pages
  const TYPE_LABEL = { 'first-timers': 'First-timers', veterans: 'Veterans' };
  const fmtDurMin = (ms) => fmtDur(ms).replace(/ \d+s$/, '');

  function fromRow(r) {
    const opened = r[2] * 1000;
    return {
      id: r[0], name: r[1] || undefined, type: r[6] || undefined,
      src: 'list', state: 'ok', opened, wipe: opened + LIFETIME, exact: true,
    };
  }

  async function loadList() {
    if (location.protocol === 'file:') {
      listError = 'file';
    } else {
      try {
        const res = await fetch('servers.json', { cache: 'no-store' });
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        list = body;
        listById = new Map(body.rows.map((r) => [r[0].toLowerCase(), r]));
        listError = null;
        resolveFromList();
      } catch (err) {
        listError = err.message;
      }
    }
    renderList();
  }

  /** Tracked servers still waiting on (or unknown to) robrunstatus take their times from the list; others get their State name. */
  function resolveFromList() {
    let changed = false;
    servers = servers.map((s) => {
      const r = listById.get(s.id.toLowerCase());
      if (!r) return s;
      if (s.state === 'queued' || s.state === 'unknown') { changed = true; return fromRow(r); }
      if (!s.name && r[1]) { changed = true; return { ...s, name: r[1], type: r[6] || undefined }; }
      return s;
    });
    if (changed) { saveServers(); renderServers(); }
  }

  function renderList() {
    const meta = $('#list-meta');
    const table = $('#list');
    if (!list) {
      table.hidden = true;
      meta.textContent = listError === 'file'
        ? 'The full list needs the local helper: close this page and open the site with start.bat.'
        : listError ? `Couldn't load the server list (${listError}). Retrying in a few minutes.` : 'Loading server list…';
      return;
    }

    const now = Date.now();
    const all = list.rows.map(fromRow);
    const up = all.filter((s) => now < s.wipe);
    const eu = up.filter((s) => s.id.startsWith('EU')).length;
    const soon = up.filter((s) => s.wipe - now <= DAY).length;

    const region = $('#f-region').value;
    const type = $('#f-type').value;
    const hideWiped = $('#f-hide-wiped').checked;
    const q = $('#f-search').value.trim().toLowerCase();
    const qId = normalizeId(q)?.toLowerCase();
    const shown = all.filter((s) => (region === 'all' || s.id.startsWith(region))
      && (type === 'all' || s.type === type)
      && (q || !hideWiped || now < s.wipe + RAID_WINDOW) // a search also finds wiped servers
      && (!q || s.id.toLowerCase().includes(q) || s.id.toLowerCase() === qId || (s.name ?? '').toLowerCase().includes(q)));
    if ($('#f-sort').value === 'newest') shown.sort((a, b) => b.opened - a.opened);
    else shown.sort((a, b) => (now >= a.wipe) - (now >= b.wipe) || a.wipe - b.wipe);

    meta.textContent = `${up.length} servers up: ${eu} EU, ${up.length - eu} East US · ${soon} wipe in the next 24h · `
      + `list from ${fmtAgo(list.at * 1000, now)} (refreshed about every 30 min, so the newest servers may be missing) · showing ${shown.length}`;

    table.querySelector('tbody').replaceChildren(...shown.map((s) => {
      const w = wipeState(s.wipe, now);
      const tr = document.createElement('tr');
      tr.dataset.id = s.id;
      tr.classList.toggle('done', w.done);

      const id = cell(s.id);
      // Under the ID: region on wide screens; the type on phones, where the Type column is hidden.
      const sub = document.createElement('span');
      sub.className = 'sub';
      sub.innerHTML = '<span class="wide-only"></span><span class="mobile-inline"></span>';
      sub.firstChild.textContent = regionOf(s.id);
      sub.lastChild.textContent = TYPE_LABEL[s.type] ?? '';
      id.append(sub);

      const when = cell(fmtWhen(s.wipe), 'num');
      when.title = fmtUtc(s.wipe);

      const st = document.createElement('td');
      const pill = document.createElement('span');
      pill.className = `pill ${w.cls}`;
      pill.textContent = w.label;
      st.append(pill);

      const act = document.createElement('td');
      act.className = 'actions';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link track';
      btn.dataset.id = s.id;
      act.append(btn);

      const inCell = cell(now < s.wipe ? fmtDurMin(s.wipe - now) : fmtAgo(s.wipe, now), 'num');
      const inSub = document.createElement('span');
      inSub.className = 'sub mobile-only';
      inSub.textContent = fmtShort(s.wipe);
      inCell.append(inSub);

      tr.append(
        id, cell(s.name ?? '—'), cell(TYPE_LABEL[s.type] ?? s.type ?? '—'),
        cell(fmtDurMin(Math.min(now, s.wipe) - s.opened), 'num'), when,
        inCell, st, act,
      );
      return tr;
    }));
    table.hidden = shown.length === 0;
    renderFresh(now);
    updateTrackButtons();
  }

  const typePill = (type) => {
    const el = document.createElement('span');
    el.className = `pill ${type === 'veterans' ? 'pill-vet' : 'pill-ft'}`;
    el.textContent = TYPE_LABEL[type] ?? type;
    return el;
  };

  /** Per region: which types opened at the most recent daily slot, and the newest open server of each type. */
  function renderFresh(now) {
    const slots = [['eu', 'EU', 'UTC', 17], ['us', 'US', 'America/New_York', 20]];
    for (const [key, region, tz, hour] of slots) {
      const rows = list.rows.filter((r) => r[0].startsWith(region) && r[6]);

      const bySlot = new Map();
      for (const r of rows) {
        const p = tzParts(r[2] * 1000, tz);
        if (p.h !== hour || p.mi > 1) continue; // opened in the first 2 minutes of the slot
        const day = Date.UTC(p.y, p.mo - 1, p.d);
        if (!bySlot.has(day)) bySlot.set(day, new Set());
        bySlot.get(day).add(r[6]);
      }
      const typesBox = $(`#fresh-${key}-types`);
      typesBox.replaceChildren();
      if (bySlot.size) {
        const last = Math.max(...bySlot.keys());
        const label = document.createElement('span');
        label.className = 'muted';
        label.textContent = `Opened at the last daily slot (${new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(last)}):`;
        typesBox.append(label, ...[...bySlot.get(last)].sort().map(typePill));
      }

      const newestBox = $(`#fresh-${key}-newest`);
      const newest = ['first-timers', 'veterans']
        .map((t) => rows.filter((r) => r[6] === t && now < r[2] * 1000 + LIFETIME).reduce((a, r) => (!a || r[2] > a[2] ? r : a), null))
        .filter(Boolean);
      newestBox.hidden = newest.length === 0;
      const label = document.createElement('div');
      label.className = 'label';
      label.textContent = 'Newest open now';
      newestBox.replaceChildren(label, ...newest.map((r) => {
        const row = document.createElement('div');
        row.className = 'fresh-row';
        const info = document.createElement('div');
        info.className = 'grow';
        info.innerHTML = '<span></span><span class="sub"></span>';
        info.firstChild.textContent = r[0];
        info.lastChild.textContent = `${r[1] ? `${r[1]} · ` : ''}opened ${fmtAgo(r[2] * 1000, now)}`;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'link track';
        btn.dataset.id = r[0];
        row.append(typePill(r[6]), info, btn);
        return row;
      }));
    }
  }

  function updateTrackButtons() {
    for (const btn of document.querySelectorAll('button.track')) {
      const tracked = Boolean(findServer(btn.dataset.id));
      btn.disabled = tracked;
      btn.innerHTML = tracked ? '✓<span class="wide-only"> Tracking</span>' : '+<span class="wide-only"> Track</span>';
      btn.title = tracked ? 'In My servers' : 'Add to My servers';
    }
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('button.track');
    if (!btn || btn.disabled) return;
    const r = listById.get(btn.dataset.id.toLowerCase());
    if (!r || findServer(r[0])) return;
    servers.push(fromRow(r));
    saveServers();
    renderServers();
    showMsg(`Tracking ${r[0]}: wipes ${fmtWhen(r[2] * 1000 + LIFETIME)}.`);
  });

  $('#f-search').addEventListener('input', renderList);
  for (const sel of ['#f-region', '#f-type', '#f-sort', '#f-hide-wiped']) $(sel).addEventListener('change', renderList);

  // ---------- start ----------

  $('#tz').textContent = Intl.DateTimeFormat().resolvedOptions().timeZone;
  renderStatus();
  renderServers();
  setInterval(tick, 1000);
  setInterval(renderList, 30_000); // lifetimes and countdowns in the list are shown to the minute
  pump();
  loadList();
  setInterval(loadList, LIST_POLL);
  // Another tab may add servers or refresh status; pick that up.
  window.addEventListener('storage', (e) => {
    if (e.key === KEY.servers) { servers = load(KEY.servers, []); renderServers(); }
    if (e.key === KEY.status) { status = load(KEY.status, null); renderStatus(); }
  });
})();
