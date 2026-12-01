(function () {
  var VERSION = '0.1.0';
  var $ = function (s) { return document.querySelector(s); };
  var filter = 'all', pending = null, current = null, urls = [];

  function loadCfg() { try { return JSON.parse(localStorage.getItem('storylife.cfg')) || { provider: 'local' }; } catch (e) { return { provider: 'local' }; } }
  function saveCfg(c) { try { localStorage.setItem('storylife.cfg', JSON.stringify(c)); } catch (e) {} }
  var cfg = loadCfg();
  var provider = Providers.create(cfg);

  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function ext(type) { return (type.split('/')[1] || 'bin').replace('jpeg', 'jpg').replace('quicktime', 'mov').split(';')[0]; }
  function remotePath(s) { return s.visibility + '/' + s.id + '.' + ext(s.type); }
  function mediaEl(blob, type, controls) {
    var url = URL.createObjectURL(blob); urls.push(url);
    var el = document.createElement(type.indexOf('video') === 0 ? 'video' : 'img');
    el.src = url;
    if (el.tagName === 'VIDEO') { el.playsInline = true; el.muted = !controls; el.controls = !!controls; el.preload = 'metadata'; }
    return el;
  }

  // ---------- Timeline ----------
  function render() {
    urls.forEach(URL.revokeObjectURL); urls = [];
    DB.all().then(function (list) {
      var tl = $('#timeline'); tl.innerHTML = '';
      list = list.filter(function (s) { return filter === 'all' || s.visibility === filter; });
      $('#empty').hidden = list.length > 0;
      var lastDay = '';
      list.forEach(function (s) {
        var day = new Date(s.createdAt).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
        if (day !== lastDay) { var h = document.createElement('h3'); h.className = 'day'; h.textContent = day; tl.appendChild(h); lastDay = day; }
        var b = document.createElement('button'); b.className = 'tile';
        b.appendChild(mediaEl(s.blob, s.type));
        var badge = document.createElement('span'); badge.className = 'badge';
        badge.textContent = (s.visibility === 'public' ? '🌍' : '🔒') + (s.synced ? ' ☁' : '');
        b.appendChild(badge);
        if (s.caption) { var c = document.createElement('span'); c.className = 'cap'; c.textContent = s.caption; b.appendChild(c); }
        b.onclick = function () { openViewer(s); };
        tl.appendChild(b);
      });
    });
  }

  document.querySelectorAll('.tabs button').forEach(function (btn) {
    btn.onclick = function () {
      document.querySelectorAll('.tabs button').forEach(function (x) { x.classList.remove('active'); });
      btn.classList.add('active'); filter = btn.dataset.filter; render();
    };
  });

  // ---------- Capture / compose ----------
  $('#capture').onchange = function (e) {
    var f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    pending = f;
    var p = $('#preview'); p.innerHTML = ''; p.appendChild(mediaEl(f, f.type, true));
    $('#caption').value = '';
    $('#composer').showModal();
  };
  $('#composer').addEventListener('close', function () {
    if ($('#composer').returnValue !== 'save' || !pending) { pending = null; return; }
    var story = {
      id: uid(), createdAt: Date.now(), type: pending.type || 'image/jpeg', blob: pending,
      caption: $('#caption').value.trim(),
      visibility: document.querySelector('input[name=vis]:checked').value, synced: false
    };
    pending = null;
    DB.put(story).then(render).then(function () { return sync(story); });
  });

  // ---------- Sync ----------
  function sync(story) {
    if (cfg.provider === 'local') return Promise.resolve();
    return provider.put(remotePath(story), story.blob, story.type)
      .then(function () { story.synced = true; return DB.put(story); })
      .then(render)
      .catch(function (err) { console.warn('sync failed', err); });
  }
  function syncAll() {
    $('#sync-status').textContent = 'Synchronisation…';
    return DB.all().then(function (list) {
      var todo = list.filter(function (s) { return !s.synced; });
      return todo.reduce(function (p, s) { return p.then(function () { return sync(s); }); }, Promise.resolve())
        .then(function () {
          var meta = list.map(function (s) { return { id: s.id, createdAt: s.createdAt, type: s.type, caption: s.caption, visibility: s.visibility, path: remotePath(s) }; });
          return provider.put('index.json', new Blob([JSON.stringify(meta)], { type: 'application/json' }), 'application/json');
        })
        .then(function () { $('#sync-status').textContent = '✓ ' + todo.length + ' story(s) envoyée(s).'; });
    }).catch(function (e) { $('#sync-status').textContent = '✗ ' + e.message; });
  }
  window.addEventListener('online', syncAll);

  // ---------- Viewer ----------
  function openViewer(s) {
    current = s;
    var m = $('#viewer-media'); m.innerHTML = ''; m.appendChild(mediaEl(s.blob, s.type, true));
    $('#viewer-meta').textContent = new Date(s.createdAt).toLocaleString() + (s.caption ? ' · ' + s.caption : '');
    $('#viewer').showModal();
  }
  $('#viewer-close').onclick = function () { $('#viewer').close(); };
  $('#viewer-delete').onclick = function () {
    if (!current || !confirm('Supprimer cette story ?')) return;
    var s = current;
    $('#viewer').close();
    DB.remove(s.id).then(render);
    if (s.synced) provider.remove(remotePath(s));
  };
  $('#viewer-share').onclick = function () {
    var s = current; if (!s) return;
    var link = s.visibility === 'public' && s.synced ? provider.publicUrl(remotePath(s)) : null;
    var file = new File([s.blob], s.id + '.' + ext(s.type), { type: s.type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], text: s.caption || 'StoryLife' }).catch(function () {});
    } else if (link && navigator.share) {
      navigator.share({ url: link, text: s.caption || 'StoryLife' }).catch(function () {});
    } else if (link) {
      prompt('Lien public :', link);
    } else {
      alert('Le partage n\'est pas disponible ici. Rends la story publique et configure un stockage S3 avec une URL publique.');
    }
  };

  // ---------- Settings ----------
  var form = $('#settings-form');
  function showProviderFields() {
    form.querySelectorAll('[data-for]').forEach(function (d) { d.hidden = d.dataset.for !== form.provider.value; });
  }
  $('#btn-settings').onclick = function () {
    Object.keys(cfg).forEach(function (k) { if (form[k]) form[k].value = cfg[k]; });
    showProviderFields(); $('#sync-status').textContent = '';
    $('#settings').showModal();
  };
  form.provider.onchange = showProviderFields;
  function readForm() {
    var c = {}; new FormData(form).forEach(function (v, k) { c[k] = v; }); return c;
  }
  $('#btn-test').onclick = function () {
    $('#sync-status').textContent = 'Test…';
    Providers.create(readForm()).test()
      .then(function () { $('#sync-status').textContent = '✓ Connexion OK'; })
      .catch(function (e) { $('#sync-status').textContent = '✗ ' + e.message + ' (vérifie les identifiants et le CORS)'; });
  };
  $('#btn-sync').onclick = function () { cfg = readForm(); provider = Providers.create(cfg); saveCfg(cfg); syncAll(); };
  $('#settings').addEventListener('close', function () {
    if ($('#settings').returnValue !== 'save') return;
    var prev = cfg.provider;
    cfg = readForm(); saveCfg(cfg); provider = Providers.create(cfg);
    if (prev !== cfg.provider) DB.all().then(function (l) { return Promise.all(l.map(function (s) { s.synced = false; return DB.put(s); })); }).then(render);
  });

  // ---------- Export / import ----------
  function blobToDataURL(b) { return new Promise(function (r) { var fr = new FileReader(); fr.onload = function () { r(fr.result); }; fr.readAsDataURL(b); }); }
  $('#btn-export').onclick = function () {
    DB.all().then(function (list) {
      return Promise.all(list.map(function (s) {
        return blobToDataURL(s.blob).then(function (d) { var o = Object.assign({}, s, { blob: d }); return o; });
      }));
    }).then(function (data) {
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify({ app: 'StoryLife', version: 1, stories: data })], { type: 'application/json' }));
      a.download = 'storylife-' + new Date().toISOString().slice(0, 10) + '.json'; a.click();
    });
  };
  $('#import').onchange = function (e) {
    var f = e.target.files[0]; if (!f) return;
    f.text().then(function (t) {
      var data = JSON.parse(t);
      return Promise.all((data.stories || []).map(function (s) {
        return fetch(s.blob).then(function (r) { return r.blob(); }).then(function (b) { s.blob = b; s.synced = false; return DB.put(s); });
      }));
    }).then(function () { $('#settings').close(); render(); })
      .catch(function (err) { alert('Import impossible : ' + err.message); });
  };

  $('#version').textContent = VERSION;
  if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) navigator.serviceWorker.register('sw.js');
  render();
})();
