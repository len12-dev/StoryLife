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
var Providers = (function () {
  function b64(s) { return btoa(unescape(encodeURIComponent(s))); }
  function join(base, path) { return base.replace(/\/+$/, '') + '/' + path; }

  // ---------- WebDAV ----------
  function WebDAV(cfg) {
    var auth = 'Basic ' + b64(cfg.webdav_user + ':' + cfg.webdav_pass);
    function req(method, path, body, type) {
      var h = { Authorization: auth };
      if (type) h['Content-Type'] = type;
      return fetch(join(cfg.webdav_url, path), { method: method, headers: h, body: body });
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
                return fetch(url.toString(), { method: method, headers: headers, body: body && method === 'PUT' ? buf : undefined });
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

  function Local() {
    var noop = function () { return Promise.resolve(); };
    return { test: noop, put: noop, remove: noop, publicUrl: function () { return null; } };
  }

  return {
    create: function (cfg) {
      if (cfg && cfg.provider === 'webdav') return WebDAV(cfg);
      if (cfg && cfg.provider === 's3') return S3(cfg);
      return Local();
    }
  };
})();
