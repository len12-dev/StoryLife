/*
 * Storage providers: StoryLife never stores your stories on its own servers.
 * Each provider puts files in a cloud space that YOU own.
 *
 * Layout on the remote:
 *   private/<id>.<ext>   media of a private story
 *   public/<id>.<ext>    media of a public story
 *   index.json           list of stories (metadata, no media)
 *
 * Note: in a browser (PWA), the server has to allow CORS from the app's origin.
 * In the native Android/iOS apps, CapacitorHttp handles the requests natively, so no CORS is needed.
 */
var API = (function () {
  // Same origin when served by the StoryLife server (PWA); the hosted instance in the native apps.

  var native = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  var BASE = !native && /^https?:$/.test(location.protocol) ? location.origin + '/api/v1' : 'https://storylife.len-studio.me/api/v1';
  function token() { try { return localStorage.getItem('storylife.token'); } catch (e) { return null; } }
  function call(method, path, body) {
    var h = {}; var t = token();
    if (t) h.Authorization = 'Bearer ' + t;
    if (body && !(body instanceof FormData)) { h['Content-Type'] = 'application/json'; body = JSON.stringify(body); }
    return fetch(BASE + path, { method: method, headers: h, body: body }).then(function (r) {
      if (r.status === 204) return null;
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || ('HTTP ' + r.status)); e.status = r.status; throw e; }
        return j;
      });
    });
  }
  return {
    base: BASE, token: token, call: call,
    setToken: function (t) { try { t ? localStorage.setItem('storylife.token', t) : localStorage.removeItem('storylife.token'); } catch (e) {} },
    media: function (url) { var t = token(); return BASE.replace(/\/api\/v1$/, '') + url + (t ? '?token=' + encodeURIComponent(t) : ''); },
    // fetch() through the StoryLife proxy, so WebDAV/S3 servers don't need CORS for the PWA
    proxied: function (url, opts) {
      var h = { Authorization: 'Bearer ' + token(), 'X-Target-URL': url };
      Object.keys(opts.headers || {}).forEach(function (k) { h['X-Forward-' + k] = opts.headers[k]; });
      return fetch(BASE + '/proxy', { method: opts.method, headers: h, body: opts.body });
    }
  };
})();

var Providers = (function () {
  function net(cfg) {
    var native = window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform();
    return cfg.use_proxy && !native && API.token() ? API.proxied : fetch.bind(window);
  }
  function b64(s) { return btoa(unescape(encodeURIComponent(s))); }
  function join(base, path) { return base.replace(/\/+$/, '') + '/' + path; }

  // ---------- WebDAV ----------
  function WebDAV(cfg) {
    var auth = 'Basic ' + b64(cfg.webdav_user + ':' + cfg.webdav_pass);
    function req(method, path, body, type) {
      var h = { Authorization: auth };
      if (type) h['Content-Type'] = type;
      return net(cfg)(join(cfg.webdav_url, path), { method: method, headers: h, body: body });
    }
    function ensureDirs() {
      return Promise.all(['private', 'public'].map(function (d) { return req('MKCOL', d + '/'); }));
    }
    return {
      test: function () {
        return req('PROPFIND', '', null).then(function (r) {
          if (r.status !== 207 && !r.ok) throw new Error('HTTP ' + r.status);
          return ensureDirs();
        });
      },
      put: function (path, blob, type) {
        return req('PUT', path, blob, type).then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); });
      },
      remove: function (path) { return req('DELETE', path); },
      publicUrl: function () { return null; } // use your provider's share link (e.g. a Nextcloud public folder)
    };
  }

  // ---------- S3 compatible (AWS Signature V4) ----------
  function S3(cfg) {
    var enc = new TextEncoder();
    function hex(buf) { return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); }
    function sha256(data) { return crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data); }
    function hmac(key, msg) {
      return crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
        .then(function (k) { return crypto.subtle.sign('HMAC', k, enc.encode(msg)); });
    }
    function signed(method, key, body, type) {
      var url = new URL(join(join(cfg.s3_endpoint, cfg.s3_bucket), key.split('/').map(encodeURIComponent).join('/')));
      var now = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
      var date = now.slice(0, 8), region = cfg.s3_region || 'us-east-1';
      var bodyP = body ? body.arrayBuffer() : Promise.resolve(new ArrayBuffer(0));
      return bodyP.then(function (buf) {
        return sha256(buf).then(function (h) {
          var payloadHash = hex(h);
          var headers = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': now };
          if (type) headers['content-type'] = type;
          var names = Object.keys(headers).sort();
          var canonical = [method, url.pathname, '', names.map(function (n) { return n + ':' + headers[n] + '\n'; }).join(''),
            names.join(';'), payloadHash].join('\n');
          var scope = date + '/' + region + '/s3/aws4_request';
          return sha256(canonical).then(function (ch) {
            var toSign = ['AWS4-HMAC-SHA256', now, scope, hex(ch)].join('\n');
            return hmac('AWS4' + cfg.s3_secret, date)
              .then(function (k) { return hmac(k, region); })
              .then(function (k) { return hmac(k, 's3'); })
              .then(function (k) { return hmac(k, 'aws4_request'); })
              .then(function (k) { return hmac(k, toSign); })
              .then(function (sig) {
                headers.authorization = 'AWS4-HMAC-SHA256 Credential=' + cfg.s3_key + '/' + scope +
                  ', SignedHeaders=' + names.join(';') + ', Signature=' + hex(sig);
                delete headers.host;
                return net(cfg)(url.toString(), { method: method, headers: headers, body: body && method === 'PUT' ? buf : undefined });
              });
          });
        });
      });
    }
    return {
      test: function () {
        return signed('PUT', '.storylife', new Blob(['ok']), 'text/plain').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); });
      },
      put: function (path, blob, type) {
        return signed('PUT', path, blob, type).then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); });
      },
      remove: function (path) { return signed('DELETE', path); },
      publicUrl: function (path) { return cfg.s3_public ? join(cfg.s3_public, path) : null; }
    };
  }

  // ---------- StoryLife hosted storage (15 GB free) ----------
  function Hosted() {
    return {
      hosted: true,
      test: function () { return API.call('GET', '/me'); },
      upload: function (s) {
        var fd = new FormData();
        fd.append('id', s.id); fd.append('caption', s.caption || ''); fd.append('visibility', s.visibility);
        fd.append('createdAt', String(s.createdAt));
        // Private stories are end-to-end encrypted before leaving the device.
        var body = s.visibility !== 'private' ? Promise.resolve(s.blob) : DB.kvGet('storyKey').then(function (key) {
          if (!key) throw new Error('Clé de chiffrement absente : reconnecte-toi.');
          fd.append('mime', s.type);
          return SLCrypto.encryptBlob(key, s.blob);
        });
        return body.then(function (blob) {
          fd.append('file', blob, s.id);
          return API.call('POST', '/stories', fd);
        }).catch(function (e) { if (e.status !== 409) throw e; });
      },
      put: function () { return Promise.resolve(); },
      remove: function (path) { return API.call('DELETE', '/stories/' + path.split('/').pop().split('.')[0]).catch(function () {}); },
      publicUrl: function (path) { return API.base.replace(/\/api\/v1$/, '') + '/api/v1/media/' + path.split('/').pop().split('.')[0]; }
    };
  }

  function Local() {
    var noop = function () { return Promise.resolve(); };
    return { test: noop, put: noop, remove: noop, publicUrl: function () { return null; } };
  }

  return {
    create: function (cfg) {
      if (cfg && cfg.provider === 'webdav') return WebDAV(cfg);
      if (cfg && cfg.provider === 's3') return S3(cfg);
      if (cfg && cfg.provider === 'storylife') return Hosted();
      return Local();
    }
  };
})();
