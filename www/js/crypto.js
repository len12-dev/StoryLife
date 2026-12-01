/*
 * End-to-end encryption of private stories (Web Crypto, AES-256-GCM).
 *
 * password ──PBKDF2-SHA256 (600k, per-user salt)──► 512 bits
 *    first 256 bits  → authKey   (sent to the server instead of the password)
 *    last 256 bits   → wrapKey   (never leaves the device)
 * storyKey: random AES-256 key, stored on the server only as AES-GCM(wrapKey, storyKey).
 * Each private story is uploaded as  [12-byte IV][AES-GCM(storyKey, media)].
 *
 * The server never sees the password, the wrapKey or the storyKey, so it can't read private stories.
 * Consequence: a forgotten password means private stories stored on the server are lost.
 */
var SLCrypto = (function () {
  var ITER = 600000, enc = new TextEncoder();
  var b64 = function (buf) { var s = ''; new Uint8Array(buf).forEach(function (b) { s += String.fromCharCode(b); }); return btoa(s); };
  var unb64 = function (s) { return Uint8Array.from(atob(s), function (c) { return c.charCodeAt(0); }); };
  var hex = function (buf) { return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); };

  function derive(password, salt) {
    return crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits'])
      .then(function (k) { return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: ITER }, k, 512); })
      .then(function (bits) {
        var auth = bits.slice(0, 32), wrap = bits.slice(32);
        return crypto.subtle.importKey('raw', wrap, 'AES-GCM', false, ['encrypt', 'decrypt']).then(function (wrapKey) {
          return { authKey: hex(auth), wrapKey: wrapKey };
        });
      });
  }
  function gcm(op, key, data, iv) { return crypto.subtle[op]({ name: 'AES-GCM', iv: iv }, key, data); }

  return {
    newSalt: function () { return b64(crypto.getRandomValues(new Uint8Array(16))); },
    derive: derive,
    /** new random story key, returned with its wrapped (encrypted) form for the server */
    createStoryKey: function (wrapKey) {
      return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']).then(function (key) {
        return crypto.subtle.exportKey('raw', key).then(function (raw) {
          var iv = crypto.getRandomValues(new Uint8Array(12));
          return gcm('encrypt', wrapKey, raw, iv).then(function (ct) {
            return { key: key, wrapped: b64(iv) + '.' + b64(ct) };
          });
        });
      });
    },
    unwrapStoryKey: function (wrapKey, wrapped) {
      var parts = wrapped.split('.');
      return gcm('decrypt', wrapKey, unb64(parts[1]), unb64(parts[0])).then(function (raw) {
        return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
      });
    },
    encryptBlob: function (key, blob) {
      var iv = crypto.getRandomValues(new Uint8Array(12));
      return blob.arrayBuffer().then(function (buf) { return gcm('encrypt', key, buf, iv); })
        .then(function (ct) { return new Blob([iv, ct], { type: 'application/octet-stream' }); });
    },
    decryptBlob: function (key, blob, type) {
      return blob.arrayBuffer().then(function (buf) { return gcm('decrypt', key, buf.slice(12), new Uint8Array(buf.slice(0, 12))); })
        .then(function (pt) { return new Blob([pt], { type: type }); });
    }
  };
})();
