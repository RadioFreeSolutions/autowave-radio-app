/**
 * AutoWave Radio Web Player — BYOS Custom Playlists (localStorage only).
 * Supports AutoWave JSON v1, bare JSON arrays, and M3U/M3U8 playlists.
 * Runs BEFORE player.js so saved custom stations merge seamlessly into AUTOWAVE_STATIONS.
 * Also handles ?import=<url> share links with user confirmation.
 */
(function (root) {
  'use strict';

  var LS_SOURCES = 'autowave_custom_sources';
  var LS_STATIONS = 'autowave_custom_stations';
  var MAX_BYTES = 2 * 1024 * 1024;
  var MAX_STATIONS = 200;
  var UUID_PREFIX = 'custom:';

  function lsGet(key, fallback) {
    try {
      var raw = root.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) { return fallback; }
  }
  function lsSet(key, val) {
    try { root.localStorage.setItem(key, JSON.stringify(val)); } catch (_) {}
  }

  function isValidHttpUrl(raw) {
    if (!raw || typeof raw !== 'string') return false;
    var t = raw.trim();
    if (!t || t.length > 2048 || /\s/.test(t)) return false;
    try {
      var u = new URL(t);
      return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.host);
    } catch (_) { return false; }
  }

  function hashKey(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function normalizeUrl(url) {
    return String(url || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  }

  function hostFallbackName(url) {
    try { return new URL(url).host.replace(/^www\./, '') || 'Custom Station'; }
    catch (_) { return 'Custom Station'; }
  }

  function toWebStation(rec) {
    var code = rec.countryCode ? String(rec.countryCode).toUpperCase() : '';
    return {
      id: rec.uuid,
      name: rec.name,
      fullName: rec.name,
      streamUrl: rec.streamUrl,
      fallbackUrl: rec.fallbackStreamUrl || rec.streamUrl,
      favicon: rec.faviconUrl || '',
      country: code || 'Custom',
      countryCode: code || 'CUSTOM',
      flag: '📻',
      tags: Array.isArray(rec.tags) && rec.tags.length ? rec.tags : ['custom'],
      isHls: Boolean(rec.isHls || /\.m3u8(\?|$)/i.test(rec.streamUrl)),
      codec: rec.isHls ? 'HLS' : 'STREAM',
      bitrate: 0,
      moods: ['ALL', 'MY_STATIONS'],
      isCustom: true,
      sourceId: rec.sourceId
    };
  }

  function parsePlaylist(text, sourceId, sourceNameHint) {
    if (!text || typeof text !== 'string' || text.length > MAX_BYTES) return null;
    var trimmed = text.replace(/^\uFEFF/, '').trim();
    if (!trimmed) return null;

    var name = sourceNameHint || 'My Playlist';
    var stations = [];

    if (trimmed[0] === '{' || trimmed[0] === '[') {
      var data;
      try { data = JSON.parse(trimmed); } catch (_) { return null; }
      var arr = Array.isArray(data) ? data : (data && Array.isArray(data.stations) ? data.stations : null);
      if (!arr) return null;
      if (!Array.isArray(data) && data.name) name = String(data.name).slice(0, 80);

      for (var i = 0; i < arr.length && stations.length < MAX_STATIONS; i++) {
        var o = arr[i];
        if (!o || typeof o !== 'object') continue;
        var streamUrl = String(o.streamUrl || o.url || o.url_resolved || '').trim();
        if (!isValidHttpUrl(streamUrl)) continue;
        var stableId = o.id || o.uuid || o.stationuuid;
        var uuid = UUID_PREFIX + (stableId ? String(stableId).replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 80) : hashKey(normalizeUrl(streamUrl)));
        stations.push({
          uuid: uuid,
          sourceId: sourceId,
          name: String(o.name || o.fullName || o.title || hostFallbackName(streamUrl)).trim().slice(0, 80),
          streamUrl: streamUrl,
          fallbackStreamUrl: isValidHttpUrl(o.fallbackUrl || o.fallbackStreamUrl) ? String(o.fallbackUrl || o.fallbackStreamUrl).trim() : null,
          faviconUrl: isValidHttpUrl(o.favicon || o.faviconUrl || o.logo) ? String(o.favicon || o.faviconUrl || o.logo).trim() : null,
          countryCode: o.countryCode || o.countrycode || null,
          tags: Array.isArray(o.tags) ? o.tags.slice(0, 8) : [],
          isHls: Boolean(o.isHls || o.hls === 1 || o.hls === true || /\.m3u8(\?|$)/i.test(streamUrl))
        });
      }
    } else {
      var lines = trimmed.split(/\r?\n/);
      var pendingName = null, pendingLogo = null, pendingGroup = null;
      for (var j = 0; j < lines.length && stations.length < MAX_STATIONS; j++) {
        var line = lines[j].trim();
        if (!line) continue;
        if (/^#EXTINF/i.test(line)) {
          var lm = line.match(/tvg-logo="([^"]+)"/i);
          var gm = line.match(/group-title="([^"]+)"/i);
          pendingLogo = lm && isValidHttpUrl(lm[1]) ? lm[1] : null;
          pendingGroup = gm ? gm[1].trim() : null;
          var ci = line.lastIndexOf(',');
          pendingName = ci >= 0 ? line.slice(ci + 1).trim().slice(0, 80) : null;
          continue;
        }
        if (line[0] === '#') continue;
        if (!isValidHttpUrl(line)) { pendingName = null; pendingLogo = null; pendingGroup = null; continue; }
        stations.push({
          uuid: UUID_PREFIX + hashKey(normalizeUrl(line)),
          sourceId: sourceId,
          name: pendingName || hostFallbackName(line),
          streamUrl: line,
          faviconUrl: pendingLogo,
          countryCode: pendingGroup && /^[A-Za-z]{2}$/.test(pendingGroup) ? pendingGroup.toUpperCase() : null,
          tags: pendingGroup && !/^[A-Za-z]{2}$/.test(pendingGroup) ? [pendingGroup] : [],
          isHls: /\.m3u8(\?|$)/i.test(line)
        });
        pendingName = null; pendingLogo = null; pendingGroup = null;
      }
    }

    if (!stations.length) return null;
    var seen = new Set();
    var deduped = [];
    for (var k = 0; k < stations.length; k++) {
      if (!seen.has(stations[k].uuid)) {
        seen.add(stations[k].uuid);
        deduped.push(stations[k]);
      }
    }
    return { name: name, stations: deduped };
  }

  function loadSources() { return lsGet(LS_SOURCES, []); }
  function loadStations() { return lsGet(LS_STATIONS, []); }

  function saveImport(sourceId, sourceUrl, parsed) {
    var sources = loadSources().filter(function (s) { return s.sourceId !== sourceId; });
    sources.push({ sourceId: sourceId, name: parsed.name, url: sourceUrl || null, lastSyncedAt: Date.now() });
    lsSet(LS_SOURCES, sources);

    var existing = loadStations().filter(function (s) { return s.sourceId !== sourceId; });
    lsSet(LS_STATIONS, existing.concat(parsed.stations));
  }

  function importText(text, nameHint, sourceUrl) {
    var sourceId = sourceUrl ? ('url:' + hashKey(normalizeUrl(sourceUrl))) : ('file:' + hashKey((nameHint || '') + '|' + text.length));
    var parsed = parsePlaylist(text, sourceId, nameHint);
    if (!parsed) return { ok: false, error: 'No valid http/https stations found in playlist (JSON or M3U).' };
    saveImport(sourceId, sourceUrl || null, parsed);
    return { ok: true, name: parsed.name, count: parsed.stations.length };
  }

  function importUrl(rawUrl) {
    var clean = String(rawUrl || '').trim();
    if (!isValidHttpUrl(clean)) return Promise.resolve({ ok: false, error: 'Enter a valid http:// or https:// URL.' });
    return fetch(clean)
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function (text) { return importText(text, 'My Playlist', clean); })
      .catch(function (err) {
        return { ok: false, error: 'Failed to fetch URL (' + (err && err.message || 'CORS/network') + '). Download the file and use Import File instead.' };
      });
  }

  function addManual(name, streamUrl) {
    var cleanUrl = String(streamUrl || '').trim();
    if (!isValidHttpUrl(cleanUrl)) return { ok: false, error: 'Enter a valid http:// or https:// stream URL.' };
    var sources = loadSources();
    if (!sources.some(function (s) { return s.sourceId === 'manual'; })) {
      sources.push({ sourceId: 'manual', name: 'Added Manually', url: null, lastSyncedAt: Date.now() });
      lsSet(LS_SOURCES, sources);
    }
    var uuid = UUID_PREFIX + hashKey(normalizeUrl(cleanUrl));
    var list = loadStations().filter(function (s) { return s.uuid !== uuid; });
    list.push({
      uuid: uuid,
      sourceId: 'manual',
      name: String(name || '').trim().slice(0, 80) || hostFallbackName(cleanUrl),
      streamUrl: cleanUrl,
      isHls: /\.m3u8(\?|$)/i.test(cleanUrl),
      tags: ['custom']
    });
    lsSet(LS_STATIONS, list);
    return { ok: true, count: 1 };
  }

  function removeSource(sourceId) {
    lsSet(LS_SOURCES, loadSources().filter(function (s) { return s.sourceId !== sourceId; }));
    lsSet(LS_STATIONS, loadStations().filter(function (s) { return s.sourceId !== sourceId; }));
  }

  function removeStation(uuid) {
    lsSet(LS_STATIONS, loadStations().filter(function (s) { return s.uuid !== uuid; }));
  }

  // Merge saved custom stations straight into window.AUTOWAVE_STATIONS before player.js runs
  var savedCustom = loadStations();
  if (savedCustom.length && Array.isArray(root.AUTOWAVE_STATIONS)) {
    var existingIds = new Set(root.AUTOWAVE_STATIONS.map(function (s) { return s.id; }));
    var additions = savedCustom.map(toWebStation).filter(function (s) { return !existingIds.has(s.id); });
    root.AUTOWAVE_STATIONS = additions.concat(root.AUTOWAVE_STATIONS);
  }

  // Simple modal UI injected on DOMContentLoaded
  function mountUi() {
    if (!root.document || !root.document.body) return;

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '+ My Stations';
    btn.title = 'Add your own stream URLs or import a JSON/M3U playlist locally';
    btn.style.cssText = 'position:fixed;bottom:14px;left:14px;z-index:900;background:#1c2633;color:#e6edf3;border:1px solid #2e4057;border-radius:999px;padding:7px 14px;font-size:12.5px;font-weight:600;cursor:pointer;box-shadow:0 4px 12px rgba(0,0,0,.35);';

    var overlay = document.createElement('div');
    overlay.style.cssText = 'display:none;position:fixed;inset:0;z-index:2000;background:rgba(0,0,0,.72);align-items:center;justify-content:center;padding:16px;';
    overlay.innerHTML =
      '<div style="width:100%;max-width:460px;max-height:85vh;overflow:auto;background:#141b24;color:#e6edf3;border:1px solid #2a3646;border-radius:14px;padding:18px;font-family:system-ui,sans-serif;">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
          '<strong style="font-size:16px;">My Stations &amp; Playlists</strong>' +
          '<button id="aw-cs-close" style="background:none;border:none;color:#8b9bb0;font-size:20px;cursor:pointer;">&times;</button>' +
        '</div>' +
        '<div style="font-size:12px;color:#8b9bb0;margin-bottom:12px;">Stored locally in your browser. Note: plain <code>http://</code> streams may be blocked on HTTPS pages (they work in the Android app).</div>' +
        '<div id="aw-cs-msg" style="display:none;font-size:12px;background:#1c2c3f;padding:8px 10px;border-radius:8px;margin-bottom:10px;"></div>' +
        '<div style="margin-bottom:12px;">' +
          '<input id="aw-cs-url" placeholder="Playlist URL (JSON / M3U)" style="width:100%;box-sizing:border-box;padding:8px;border-radius:8px;border:1px solid #2a3646;background:#0f1419;color:#e6edf3;margin-bottom:6px;" />' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
            '<button id="aw-cs-sync" style="padding:7px 12px;border-radius:8px;border:none;background:#00e676;color:#08121d;font-weight:700;cursor:pointer;">Sync URL</button>' +
            '<label style="padding:7px 12px;border-radius:8px;border:1px solid #2a3646;background:#1c2633;color:#e6edf3;font-size:13px;cursor:pointer;">Import File<input id="aw-cs-file" type="file" accept=".json,.m3u,.m3u8,.txt" style="display:none;" /></label>' +
          '</div>' +
        '</div>' +
        '<div style="border-top:1px solid #243040;padding-top:10px;margin-bottom:12px;">' +
          '<input id="aw-cs-name" placeholder="Station name" style="width:100%;box-sizing:border-box;padding:8px;border-radius:8px;border:1px solid #2a3646;background:#0f1419;color:#e6edf3;margin-bottom:6px;" />' +
          '<input id="aw-cs-stream" placeholder="Stream URL (https://...)" style="width:100%;box-sizing:border-box;padding:8px;border-radius:8px;border:1px solid #2a3646;background:#0f1419;color:#e6edf3;margin-bottom:6px;" />' +
          '<button id="aw-cs-add" style="padding:7px 12px;border-radius:8px;border:none;background:#58a6ff;color:#08121d;font-weight:700;cursor:pointer;">Add Station</button>' +
        '</div>' +
        '<div id="aw-cs-list" style="font-size:12.5px;"></div>' +
      '</div>';

    document.body.appendChild(btn);
    document.body.appendChild(overlay);

    var msgEl = overlay.querySelector('#aw-cs-msg');
    function showMsg(txt) {
      msgEl.textContent = txt;
      msgEl.style.display = 'block';
    }
    function renderList() {
      var listEl = overlay.querySelector('#aw-cs-list');
      var sources = loadSources();
      var stations = loadStations();
      if (!sources.length && !stations.length) {
        listEl.innerHTML = '<div style="color:#8b9bb0;">No custom stations yet.</div>';
        return;
      }
      var html = '';
      if (sources.length) {
        html += '<div style="color:#8b9bb0;margin-bottom:4px;font-weight:600;">Saved Sources</div>';
        sources.forEach(function (s) {
          html += '<div style="display:flex;justify-content:space-between;align-items:center;padding:5px 0;border-bottom:1px solid #1e2835;">' +
            '<span>' + escapeHtml(s.name) + '</span>' +
            '<button data-del-src="' + escapeHtml(s.sourceId) + '" style="background:none;border:none;color:#ff7b72;cursor:pointer;">Remove</button></div>';
        });
      }
      if (stations.length) {
        html += '<div style="color:#8b9bb0;margin:8px 0 4px;font-weight:600;">Custom Stations</div>';
        stations.slice(0, 50).forEach(function (s) {
          html += '<div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;border-bottom:1px solid #1e2835;">' +
            '<span>' + escapeHtml(s.name) + (/^http:\/\//i.test(s.streamUrl) ? ' <small style="color:#e3b341;">(http)</small>' : '') + '</span>' +
            '<button data-del-st="' + escapeHtml(s.uuid) + '" style="background:none;border:none;color:#ff7b72;cursor:pointer;">×</button></div>';
        });
      }
      html += '<div style="margin-top:8px;color:#8b9bb0;font-size:11.5px;">Reload the page after changes to update the player list.</div>';
      listEl.innerHTML = html;
      listEl.querySelectorAll('[data-del-src]').forEach(function (b) {
        b.onclick = function () { removeSource(b.getAttribute('data-del-src')); renderList(); showMsg('Source removed. Reload to refresh list.'); };
      });
      listEl.querySelectorAll('[data-del-st]').forEach(function (b) {
        b.onclick = function () { removeStation(b.getAttribute('data-del-st')); renderList(); showMsg('Station removed. Reload to refresh list.'); };
      });
    }
    function escapeHtml(s) {
      return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    btn.onclick = function () { renderList(); overlay.style.display = 'flex'; };
    overlay.querySelector('#aw-cs-close').onclick = function () { overlay.style.display = 'none'; };
    overlay.onclick = function (e) { if (e.target === overlay) overlay.style.display = 'none'; };

    overlay.querySelector('#aw-cs-sync').onclick = function () {
      var u = overlay.querySelector('#aw-cs-url').value.trim();
      if (!u) return;
      showMsg('Loading...');
      importUrl(u).then(function (res) {
        if (res.ok) { showMsg('Saved ' + res.name + ' (' + res.count + '). Reloading...'); setTimeout(function () { location.reload(); }, 700); }
        else showMsg(res.error);
      });
    };
    overlay.querySelector('#aw-cs-file').onchange = function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        var res = importText(String(reader.result || ''), file.name);
        if (res.ok) { showMsg('Imported ' + res.name + ' (' + res.count + '). Reloading...'); setTimeout(function () { location.reload(); }, 700); }
        else showMsg(res.error);
      };
      reader.readAsText(file);
    };
    overlay.querySelector('#aw-cs-add').onclick = function () {
      var name = overlay.querySelector('#aw-cs-name').value;
      var stream = overlay.querySelector('#aw-cs-stream').value;
      var res = addManual(name, stream);
      if (res.ok) { showMsg('Station added. Reloading...'); setTimeout(function () { location.reload(); }, 600); }
      else showMsg(res.error);
    };

    // Handle ?import=<url> share link (with explicit confirmation)
    try {
      var params = new URLSearchParams(location.search);
      var imp = params.get('import');
      if (imp && isValidHttpUrl(imp)) {
        if (confirm('Import custom radio playlist from:\n' + imp + '?')) {
          importUrl(imp).then(function (res) {
            if (res.ok) {
              params.delete('import');
              var clean = location.pathname + (params.toString() ? '?' + params.toString() : '');
              history.replaceState(null, '', clean);
              location.reload();
            } else {
              overlay.style.display = 'flex';
              renderList();
              showMsg(res.error);
            }
          });
        }
      }
    } catch (_) {}
  }

  if (root.document) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountUi);
    else mountUi();
  }

  root.AutoWaveCustomPlaylists = {
    isValidHttpUrl: isValidHttpUrl,
    parsePlaylist: parsePlaylist,
    importText: importText,
    importUrl: importUrl,
    addManual: addManual,
    removeSource: removeSource,
    removeStation: removeStation,
    loadSources: loadSources,
    loadStations: loadStations
  };
})(typeof window !== 'undefined' ? window : this);
