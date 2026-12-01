(function () {
  var VERSION = '0.1.0';
  var $ = function (s) { return document.querySelector(s); };
  var filter = 'all', pending = null, current = null, urls = [];

  function loadCfg() { try { return JSON.parse(localStorage.getItem('storylife.cfg')) || { provider: 'local' }; } catch (e) { return { provider: 'local' }; } }
  function saveCfg(c) { try { localStorage.setItem('storylife.cfg', JSON.stringify(c)); } catch (e) {} }
  var LOCAL = (window.STORYLIFE_CONFIG || {}).mode === 'local';
  if (LOCAL) document.body.classList.add('local-only');
  var cfg = LOCAL ? { provider: 'local' } : loadCfg();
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
  function renderFeed() {
    var tl = $('#timeline'); tl.innerHTML = '';
    if (!API.token()) { $('#empty').hidden = false; $('#empty').textContent = 'Connecte-toi à ton compte StoryLife (⚙) pour voir les stories publiques de tes amis.'; return; }
    API.call('GET', '/feed').then(function (list) {
      $('#empty').hidden = list.length > 0;
      $('#empty').textContent = 'Rien pour l\'instant. Suis des amis avec le bouton « Suivre ».';
      list.forEach(function (s) {
        var b = document.createElement('button'); b.className = 'tile';
        var el = document.createElement(s.type.indexOf('video') === 0 ? 'video' : 'img');
        el.src = API.media(s.mediaUrl); if (el.tagName === 'VIDEO') { el.muted = true; el.playsInline = true; el.preload = 'metadata'; }
        b.appendChild(el);
        var badge = document.createElement('span'); badge.className = 'badge'; badge.textContent = '@' + s.author; b.appendChild(badge);
        if (s.caption) { var c = document.createElement('span'); c.className = 'cap'; c.textContent = s.caption; b.appendChild(c); }
        b.onclick = function () { openViewer(s); };
        tl.appendChild(b);
      });
    }).catch(function (e) { $('#empty').hidden = false; $('#empty').textContent = 'Fil indisponible : ' + e.message; });
  }

  function render() {
    urls.forEach(URL.revokeObjectURL); urls = [];
    if (filter === 'feed') return renderFeed();
    $('#empty').textContent = 'Aucune story pour l\'instant. Appuie sur + pour commencer ton histoire.';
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
        badge.textContent = (s.visibility === 'public' ? '👥' : '🔒') + (s.synced && !LOCAL ? ' ☁' : '');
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
    var up = provider.upload ? provider.upload(story) : provider.put(remotePath(story), story.blob, story.type);
    return up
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
          if (provider.hosted) return;
          var meta = list.map(function (s) { return { id: s.id, createdAt: s.createdAt, type: s.type, caption: s.caption, visibility: s.visibility, path: remotePath(s) }; });
          return provider.put('index.json', new Blob([JSON.stringify(meta)], { type: 'application/json' }), 'application/json');
        })
        .then(function () { $('#sync-status').textContent = '✓ ' + todo.length + ' story(s) envoyée(s).'; });
    }).catch(function (e) { $('#sync-status').textContent = '✗ ' + e.message; });
  }
  if (!LOCAL) window.addEventListener('online', syncAll);

  // ---------- Viewer ----------
  function openViewer(s) {
    current = s;
    var remote = !s.blob, m = $('#viewer-media'); m.innerHTML = '';
    if (remote) {
      var el = document.createElement(s.type.indexOf('video') === 0 ? 'video' : 'img');
      el.src = API.media(s.mediaUrl); if (el.tagName === 'VIDEO') { el.controls = true; el.playsInline = true; }
      m.appendChild(el);
    } else m.appendChild(mediaEl(s.blob, s.type, true));
    $('#viewer-share').hidden = $('#viewer-delete').hidden = remote;
    $('#viewer-report').hidden = !remote;
    $('#viewer-meta').textContent = (remote ? '@' + s.author + ' · ' : '') + new Date(s.createdAt).toLocaleString() + (s.caption ? ' · ' + s.caption : '');
    $('#viewer').showModal();
  }
  $('#viewer-report').onclick = function () {
    var reasons = { '1': 'child_safety', '2': 'illegal', '3': 'violence', '4': 'harassment', '5': 'nudity', '6': 'spam', '7': 'other' };
    var r = prompt('Signaler cette story :\n1. Mise en danger d\'enfant\n2. Contenu illégal\n3. Violence\n4. Harcèlement\n5. Nudité\n6. Spam\n7. Autre\n\nNuméro :');
    if (!reasons[r]) return;
    API.call('POST', '/stories/' + current.id + '/report', { reason: reasons[r] })
      .then(function () { alert('Merci, le signalement a été transmis à la modération.'); $('#viewer').close(); render(); })
      .catch(function (e) { alert(e.message); });
  };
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
    form.use_proxy.checked = !!cfg.use_proxy;
    Object.keys(cfg).forEach(function (k) { if (form[k] && form[k].type !== 'checkbox') form[k].value = cfg[k]; });
    showProviderFields(); $('#sync-status').textContent = ''; if (!LOCAL) refreshAccount();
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

  // ---------- Account ----------
  function gb(n) { return (n / 1073741824).toFixed(2) + ' Go'; }
  function refreshAccount() {
    var box = $('#account');
    if (!API.token()) { box.dataset.state = 'out'; return; }
    API.call('GET', '/me').then(function (me) {
      box.dataset.state = 'in';
      $('#account-name').textContent = '@' + me.username; refreshFriends();
      $('#account-usage').textContent = gb(me.storage.usedBytes) + ' / ' + gb(me.storage.quotaBytes) +
        ' · prochaine archive zip dans ' + gb(me.storage.nextArchiveInBytes);
      return API.call('GET', '/archives');
    }).then(function (arch) {
      var ul = $('#archives'); ul.innerHTML = '';
      (arch || []).forEach(function (a) {
        var li = document.createElement('li');
        if (a.status === 'ready') {
          var link = document.createElement('a'); link.href = API.media(a.downloadUrl); link.textContent =
            new Date(a.createdAt).toLocaleDateString() + ' · ' + a.storyCount + ' stories · ' + gb(a.size);
          li.appendChild(link);
        } else li.textContent = 'Archive ' + a.status + '…';
        ul.appendChild(li);
      });
    }).catch(function (e) { if (e.status === 401) { API.setToken(null); box.dataset.state = 'out'; } });
  }
  // Password never leaves the device: PBKDF2 gives an auth key (sent) + a wrap key (kept) for E2E encryption.
  function authSubmit(mode) {
    var login = $('#acc-login').value.trim(), pw = $('#acc-pass').value, msg = $('#account-msg');
    if (pw.length < 8) { msg.textContent = 'Mot de passe : 8 caractères minimum.'; return; }
    msg.textContent = 'Dérivation des clés…';
    var saltP = mode === 'register' ? Promise.resolve(SLCrypto.newSalt())
      : API.call('GET', '/auth/salt?login=' + encodeURIComponent(login)).then(function (r) { return r.salt; });
    var salt;
    saltP.then(function (s) { salt = s; return SLCrypto.derive(pw, salt); }).then(function (k) {
      if (mode === 'login') {
        return API.call('POST', '/auth/login', { login: login, password: k.authKey }).then(function (r) {
          return SLCrypto.unwrapStoryKey(k.wrapKey, r.wrappedKey).then(function (key) { return { r: r, key: key }; });
        });
      }
      return SLCrypto.createStoryKey(k.wrapKey).then(function (sk) {
        return API.call('POST', '/auth/register', { username: $('#acc-user').value.trim(), email: login,
          password: k.authKey, salt: salt, wrappedKey: sk.wrapped })
          // keep a non-extractable copy on this device
          .then(function (r) { return SLCrypto.unwrapStoryKey(k.wrapKey, sk.wrapped).then(function (key) { return { r: r, key: key }; }); });
      });
    }).then(function (o) {
      API.setToken(o.r.token); $('#acc-pass').value = ''; msg.textContent = '';
      return DB.kvSet('storyKey', o.key);
    }).then(function () {
      if (cfg.provider === 'local') { cfg.provider = 'storylife'; saveCfg(cfg); provider = Providers.create(cfg); form.provider.value = 'storylife'; showProviderFields(); }
      refreshAccount();
    }).catch(function (e) {
      msg.textContent = { invalid_credentials: 'Identifiants incorrects.', already_exists: 'Nom ou e-mail déjà utilisé.' }[e.message] || e.message;
    });
  }
  $('#btn-login').onclick = function () { authSubmit('login'); };
  $('#btn-register').onclick = function () { authSubmit('register'); };
  $('#btn-logout').onclick = function () {
    API.call('POST', '/auth/logout').catch(function () {}).then(function () { API.setToken(null); return DB.kvSet('storyKey'); }).then(refreshAccount);
  };
  function follow(name) {
    return API.call('PUT', '/users/' + encodeURIComponent(name.replace(/^@/, '')) + '/follow');
  }
  $('#btn-follow').onclick = function () {
    var u = prompt('Nom d\'utilisateur à ajouter en ami :'); if (!u) return;
    follow(u).then(function () { alert('Demande envoyée à @' + u.replace(/^@/, '') + '. Vous serez amis quand il ou elle t\'ajoutera aussi.'); refreshFriends(); })
      .catch(function (e) { alert(e.status === 404 ? 'Utilisateur introuvable.' : e.message); });
  };
  function refreshFriends() {
    API.call('GET', '/friends').then(function (f) {
      var box = $('#friends'); box.innerHTML = '';
      f.requests.forEach(function (name) {
        var li = document.createElement('li'); li.textContent = '@' + name + ' veut être ton ami ';
        var b = document.createElement('button'); b.type = 'button'; b.className = 'ghost'; b.textContent = 'Accepter';
        b.onclick = function () { follow(name).then(refreshFriends); };
        li.appendChild(b); box.appendChild(li);
      });
      f.friends.forEach(function (name) { var li = document.createElement('li'); li.textContent = '👥 @' + name; box.appendChild(li); });
    }).catch(function () {});
  }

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
