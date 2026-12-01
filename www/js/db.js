/* Local storage of stories in IndexedDB. Stories never expire. */
var DB = (function () {
  var NAME = 'storylife', VERSION = 1, STORE = 'stories';
  var dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise(function (resolve, reject) {
      var req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = function () {
        var s = req.result.createObjectStore(STORE, { keyPath: 'id' });
        s.createIndex('createdAt', 'createdAt');
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbp;
  }

  function tx(mode, fn) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, mode);
        var result = fn(t.objectStore(STORE));
        t.oncomplete = function () { resolve(result && result.result !== undefined ? result.result : result); };
        t.onerror = function () { reject(t.error); };
      });
    });
  }

  return {
    put: function (story) { return tx('readwrite', function (s) { return s.put(story); }); },
    get: function (id) { return tx('readonly', function (s) { return s.get(id); }); },
    remove: function (id) { return tx('readwrite', function (s) { return s.delete(id); }); },
    all: function () {
      return tx('readonly', function (s) { return s.getAll(); }).then(function (list) {
        return list.sort(function (a, b) { return b.createdAt - a.createdAt; });
      });
    }
  };
})();
