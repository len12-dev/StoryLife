/* Local storage in IndexedDB: stories (never expire) + kv (e.g. the non-extractable story key). */
var DB = (function () {
  var NAME = 'storylife', VERSION = 2;
  var dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise(function (resolve, reject) {
      var req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('stories')) db.createObjectStore('stories', { keyPath: 'id' }).createIndex('createdAt', 'createdAt');
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbp;
  }

  function tx(store, mode, fn) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(store, mode);
        var r = fn(t.objectStore(store));
        t.oncomplete = function () { resolve(r && 'result' in r ? r.result : undefined); };
        t.onerror = function () { reject(t.error); };
      });
    });
  }

  return {
    put: function (story) { return tx('stories', 'readwrite', function (s) { return s.put(story); }); },
    get: function (id) { return tx('stories', 'readonly', function (s) { return s.get(id); }); },
    remove: function (id) { return tx('stories', 'readwrite', function (s) { return s.delete(id); }); },
    all: function () {
      return tx('stories', 'readonly', function (s) { return s.getAll(); }).then(function (list) {
        return list.sort(function (a, b) { return b.createdAt - a.createdAt; });
      });
    },
    kvGet: function (k) { return tx('kv', 'readonly', function (s) { return s.get(k); }); },
    kvSet: function (k, v) { return tx('kv', 'readwrite', function (s) { return v === undefined ? s.delete(k) : s.put(v, k); }); }
  };
})();
