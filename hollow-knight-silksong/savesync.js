/*
 * FrivPlus save adapter for Hollow Knight: Silksong.
 *
 * Silksong is a Unity WebGL build. Its generated runtime is not shipped as
 * readable C# source, so this adapter discovers the Emscripten IDBFS database
 * by its FILE_DATA object store instead of guessing a database name.
 *
 * It only exports file records and restores them with upserts. It never clears
 * a database, deletes existing records, or touches the game's asset Cache API.
 */
(function () {
  'use strict';

  var GAME_ID = 'hollow-knight-silksong';
  var FORMAT = 'frivplus-silksong-idbfs';
  var VERSION = 1;
  var STORE_NAME = 'FILE_DATA';
  var MAX_FILES = 5000;
  var MAX_FILE_BYTES = 128 * 1024 * 1024;

  var knownDatabases = new Map();
  var scanTimer = null;
  var scanRunning = false;
  var pendingFingerprint = null;
  var pendingAt = 0;
  var lastFingerprint = null;
  var lastAttemptAt = 0;
  var installed = false;

  function warn(message, error) {
    try { console.warn('[FrivPlus Silksong]', message, error || ''); } catch (_) {}
  }

  function getParentOrigin() {
    try {
      if (document.referrer) return new URL(document.referrer).origin;
    } catch (_) {}
    return '*';
  }

  function toBytes(value) {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    }
    return null;
  }

  function bytesToBase64(bytes) {
    var binary = '';
    for (var offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  }

  function base64ToBytes(value) {
    var binary;
    try { binary = atob(value); }
    catch (_) { throw new Error('O backup do Silksong contém dados em Base64 inválidos.'); }
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function isDirectoryMode(mode) {
    return (Number(mode) & 0xF000) === 0x4000;
  }

  function isFileRecord(key, value) {
    if (typeof key !== 'string' || key.charAt(0) !== '/') return false;
    if (!value || typeof value !== 'object' || value.contents === undefined) return false;
    if (isDirectoryMode(value.mode)) return false;
    var bytes = toBytes(value.contents);
    return !!bytes && bytes.length > 0;
  }

  function rememberDatabase(db) {
    if (!db || !db.name || !db.objectStoreNames || !db.objectStoreNames.contains(STORE_NAME)) return;
    knownDatabases.set(db.name, {
      name: db.name,
      version: db.version,
      stores: Array.from(db.objectStoreNames)
    });
    try {
      db.addEventListener('versionchange', function () {
        try { db.close(); } catch (_) {}
      });
    } catch (_) {}
  }

  function installDatabaseDiscovery() {
    if (installed || !window.indexedDB) return;
    installed = true;

    var originalOpen = window.indexedDB.open.bind(window.indexedDB);
    try {
      window.indexedDB.open = function () {
        var request = originalOpen.apply(window.indexedDB, arguments);
        try {
          request.addEventListener('success', function () {
            rememberDatabase(request.result);
          });
        } catch (_) {}
        return request;
      };
    } catch (error) {
      warn('Não foi possível observar a abertura dos bancos IndexedDB.', error);
    }

    // A completed write transaction is the reliable signal that Unity has
    // committed a filesystem snapshot to IDBFS. The game's Cache API is not
    // observed because it does not use IDBObjectStore.
    try {
      var prototype = window.IDBObjectStore && window.IDBObjectStore.prototype;
      ['put', 'add', 'delete', 'clear'].forEach(function (method) {
        if (!prototype || typeof prototype[method] !== 'function') return;
        var original = prototype[method];
        prototype[method] = function () {
          var store = this;
          var transaction = store.transaction;
          var db = transaction && transaction.db;
          var result = original.apply(store, arguments);
          if (db && store.name === STORE_NAME && db.objectStoreNames.contains(STORE_NAME)) {
            rememberDatabase(db);
            try {
              transaction.addEventListener('complete', scheduleScan, { once: true });
            } catch (_) {
              transaction.oncomplete = scheduleScan;
            }
          }
          return result;
        };
      });
    } catch (error) {
      warn('Não foi possível observar gravações do IDBFS.', error);
    }
  }

  async function discoverDatabases() {
    installDatabaseDiscovery();

    if (window.indexedDB && typeof window.indexedDB.databases === 'function') {
      try {
        var infos = await window.indexedDB.databases();
        for (var i = 0; i < infos.length; i++) {
          var info = infos[i];
          if (!info || !info.name) continue;
          await new Promise(function (resolve) {
            var request;
            try { request = window.indexedDB.open(info.name); }
            catch (_) { resolve(); return; }
            request.onsuccess = function () {
              rememberDatabase(request.result);
              try { request.result.close(); } catch (_) {}
              resolve();
            };
            request.onerror = function () { resolve(); };
            request.onblocked = function () { resolve(); };
          });
        }
      } catch (error) {
        warn('A listagem de bancos IndexedDB não está disponível neste navegador.', error);
      }
    }

    return Array.from(knownDatabases.values()).filter(function (item) {
      return item.stores.indexOf(STORE_NAME) !== -1;
    });
  }

  function readDatabase(info) {
    return new Promise(function (resolve, reject) {
      var request;
      try { request = window.indexedDB.open(info.name); }
      catch (error) { reject(error); return; }

      request.onsuccess = function () {
        var db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.close();
          resolve(null);
          return;
        }

        var transaction;
        var records = [];
        try {
          transaction = db.transaction(STORE_NAME, 'readonly');
          var cursorRequest = transaction.objectStore(STORE_NAME).openCursor();
          cursorRequest.onsuccess = function (event) {
            var cursor = event.target.result;
            if (!cursor) return;
            if (isFileRecord(cursor.primaryKey, cursor.value)) {
              var bytes = toBytes(cursor.value.contents);
              if (bytes && bytes.length <= MAX_FILE_BYTES) {
                records.push({
                  key: String(cursor.primaryKey),
                  data: bytesToBase64(bytes),
                  timestamp: cursor.value.timestamp instanceof Date
                    ? cursor.value.timestamp.getTime()
                    : Number(cursor.value.timestamp) || Date.now(),
                  mode: Number(cursor.value.mode) || 33206
                });
              }
            }
            if (records.length > MAX_FILES) {
              try { transaction.abort(); } catch (_) {}
              return;
            }
            cursor.continue();
          };
          transaction.oncomplete = function () {
            db.close();
            if (records.length > MAX_FILES) {
              reject(new Error('O Silksong possui mais de ' + MAX_FILES + ' arquivos; a exportação foi interrompida por segurança.'));
            } else {
              resolve({ name: info.name, version: db.version, files: records });
            }
          };
          transaction.onerror = transaction.onabort = function () {
            var error = transaction.error || new Error('Falha ao ler o banco de saves do Silksong.');
            db.close();
            reject(error);
          };
        } catch (error) {
          try { db.close(); } catch (_) {}
          reject(error);
        }
      };
      request.onerror = function () {
        reject(request.error || new Error('Não foi possível abrir o banco do Silksong.'));
      };
    });
  }

  async function collectSaveData() {
    var databases = await discoverDatabases();
    var snapshots = [];

    for (var i = 0; i < databases.length; i++) {
      var snapshot = await readDatabase(databases[i]);
      if (snapshot && snapshot.files.length) snapshots.push(snapshot);
    }

    var files = [];
    snapshots.forEach(function (snapshot) {
      snapshot.files.forEach(function (file) {
        files.push({
          database: snapshot.name,
          key: file.key,
          data: file.data,
          timestamp: file.timestamp,
          mode: file.mode
        });
      });
    });

    if (!files.length) {
      throw new Error('Ainda não encontrei arquivos de salvamento do Silksong. Entre no jogo e crie um perfil primeiro.');
    }

    return {
      gameId: GAME_ID,
      format: FORMAT,
      version: VERSION,
      storage: 'unity-webgl-idbfs',
      store: STORE_NAME,
      encoding: 'base64',
      databases: snapshots.map(function (snapshot) {
        return { name: snapshot.name, version: snapshot.version };
      }),
      files: files
    };
  }

  function normalizeKey(key) {
    if (typeof key !== 'string' || key.charAt(0) !== '/' || key.length > 2048 || key.indexOf('\0') !== -1) {
      return null;
    }
    var parts = key.split('/');
    for (var i = 1; i < parts.length; i++) {
      if (parts[i] === '.' || parts[i] === '..') return null;
    }
    return key;
  }

  function openWritableDatabase(info) {
    return new Promise(function (resolve, reject) {
      var request;
      try {
        // Open the current schema when it exists. If this is a brand-new
        // browser profile, create the minimal IDBFS store at version 1; Unity
        // can perform its own normal upgrade when it boots.
        request = window.indexedDB.open(info.name);
      } catch (error) { reject(error); return; }

      request.onupgradeneeded = function (event) {
        var db = event.target.result;
        var transaction = event.target.transaction;
        var store = db.objectStoreNames.contains(STORE_NAME)
          ? transaction.objectStore(STORE_NAME)
          : db.createObjectStore(STORE_NAME);
        if (!store.indexNames.contains('timestamp')) {
          store.createIndex('timestamp', 'timestamp', { unique: false });
        }
      };
      request.onsuccess = function () {
        var db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.close();
          reject(new Error('O banco ' + info.name + ' não contém o armazenamento FILE_DATA.'));
          return;
        }
        resolve(db);
      };
      request.onerror = function () {
        reject(request.error || new Error('Não foi possível abrir o banco para restauração.'));
      };
      request.onblocked = function () {
        reject(new Error('O banco do Silksong está ocupado por outra aba. Feche outras abas do jogo e tente novamente.'));
      };
    });
  }

  async function restoreSaveData(saveData) {
    if (!saveData || saveData.gameId !== GAME_ID || saveData.format !== FORMAT ||
        saveData.version !== VERSION || saveData.storage !== 'unity-webgl-idbfs' ||
        saveData.store !== STORE_NAME || saveData.encoding !== 'base64' ||
        !Array.isArray(saveData.databases) || !saveData.databases.length ||
        !Array.isArray(saveData.files) || !saveData.files.length) {
      throw new Error('Este backup não é compatível com a integração de saves do Silksong.');
    }

    var databaseMap = new Map();
    saveData.databases.forEach(function (database) {
      if (database && typeof database.name === 'string' && database.name &&
          Number.isInteger(Number(database.version)) && Number(database.version) > 0) {
        databaseMap.set(database.name, {
          name: database.name,
          version: Number(database.version)
        });
      }
    });

    var prepared = new Map();
    saveData.files.forEach(function (file) {
      if (!file || typeof file !== 'object') return;
      var database = databaseMap.get(file.database);
      var key = normalizeKey(file.key);
      if (!database || !key || typeof file.data !== 'string') return;

      var bytes = base64ToBytes(file.data);
      if (!bytes.length || bytes.length > MAX_FILE_BYTES) return;
      var timestamp = Number(file.timestamp);
      var mode = Number(file.mode);
      if (!prepared.has(database.name)) prepared.set(database.name, []);
      prepared.get(database.name).push({
        key: key,
        value: {
          timestamp: new Date(Number.isFinite(timestamp) && timestamp > 0 ? timestamp : Date.now()),
          mode: Number.isFinite(mode) ? mode : 33206,
          contents: bytes
        }
      });
    });

    if (!prepared.size) throw new Error('O backup não contém arquivos de save válidos.');

    var restoredCount = 0;
    for (var entry of prepared.entries()) {
      var info = databaseMap.get(entry[0]);
      var records = entry[1];
      var db = await openWritableDatabase(info);
      await new Promise(function (resolve, reject) {
        var transaction;
        try {
          transaction = db.transaction(STORE_NAME, 'readwrite');
          var store = transaction.objectStore(STORE_NAME);
          records.forEach(function (record) {
            // Upsert only: unrelated files and records are never deleted.
            store.put(record.value, record.key);
          });
        } catch (error) {
          db.close();
          reject(error);
          return;
        }
        transaction.oncomplete = function () {
          restoredCount += records.length;
          db.close();
          resolve();
        };
        transaction.onerror = transaction.onabort = function () {
          var error = transaction.error || new Error('Falha ao restaurar arquivos do Silksong.');
          db.close();
          reject(error);
        };
      });
    }

    return { reloadRequired: true, fileCount: restoredCount };
  }

  function fingerprint(saveData) {
    var hash = 2166136261;
    function add(value) {
      value = String(value);
      for (var i = 0; i < value.length; i++) {
        hash ^= value.charCodeAt(i) & 255;
        hash = Math.imul(hash, 16777619);
      }
      hash ^= 0;
      hash = Math.imul(hash, 16777619);
    }
    saveData.files.forEach(function (file) {
      add(file.database);
      add(file.key);
      add(file.data);
    });
    return saveData.files.length + ':' + (hash >>> 0).toString(16);
  }

  async function scanForAutomaticSave() {
    if (scanRunning) return;
    if (pendingFingerprint && Date.now() - pendingAt < 30000) return;
    scanRunning = true;
    try {
      var saveData = await collectSaveData();
      var currentFingerprint = fingerprint(saveData);
      if (currentFingerprint === lastFingerprint) return;
      if (Date.now() - lastAttemptAt < 5000) return;

      pendingFingerprint = currentFingerprint;
      pendingAt = Date.now();
      lastAttemptAt = Date.now();
      window.parent.postMessage({
        type: 'frivplus:auto-save',
        gameId: GAME_ID,
        requestId: 'silksong-auto-' + Date.now(),
        fingerprint: currentFingerprint,
        slotName: 'Principal',
        saveData: saveData
      }, getParentOrigin());
    } catch (error) {
      // No save DB or profile yet is expected on a fresh installation.
      if (error && error.message && error.message.indexOf('Ainda não encontrei') === -1) {
        warn('Não foi possível gerar o salvamento automático.', error);
      }
    } finally {
      scanRunning = false;
    }
  }

  function scheduleScan() {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(scanForAutomaticSave, 1200);
  }

  function startAutoSaveMonitor() {
    installDatabaseDiscovery();
    if (!scanTimer) {
      setTimeout(scanForAutomaticSave, 4000);
      scanTimer = setInterval(scanForAutomaticSave, 8000);
    }
  }

  window.frivPlusSaveAdapter = {
    exportSave: collectSaveData,
    importSave: restoreSaveData,
    startAutoSaveMonitor: startAutoSaveMonitor
  };

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent || !event.data || typeof event.data !== 'object') return;
    var message = event.data;
    if (message.gameId !== GAME_ID || typeof message.requestId !== 'string') return;
    var targetOrigin = event.origin && event.origin !== 'null' ? event.origin : '*';

    if (message.type === 'frivplus:auto-save-ack') {
      if (message.fingerprint === pendingFingerprint) {
        if (message.success === true) lastFingerprint = pendingFingerprint;
        pendingFingerprint = null;
        pendingAt = 0;
      }
      return;
    }

    if (message.type === 'frivplus:save-request') {
      collectSaveData().then(function (saveData) {
        window.parent.postMessage({
          type: 'frivplus:save-response',
          gameId: GAME_ID,
          requestId: message.requestId,
          slotName: 'Principal',
          saveData: saveData
        }, targetOrigin);
      }).catch(function (error) {
        window.parent.postMessage({
          type: 'frivplus:save-response',
          gameId: GAME_ID,
          requestId: message.requestId,
          error: error instanceof Error ? error.message : 'Falha ao exportar os saves do Silksong.'
        }, targetOrigin);
      });
      return;
    }

    if (message.type === 'frivplus:restore-request') {
      restoreSaveData(message.saveData).then(function (result) {
        window.parent.postMessage({
          type: 'frivplus:restore-response',
          gameId: GAME_ID,
          requestId: message.requestId,
          success: true,
          fileCount: result.fileCount
        }, targetOrigin);
        setTimeout(function () { window.location.reload(); }, 700);
      }).catch(function (error) {
        window.parent.postMessage({
          type: 'frivplus:restore-response',
          gameId: GAME_ID,
          requestId: message.requestId,
          success: false,
          error: error instanceof Error ? error.message : 'Falha ao restaurar os saves do Silksong.'
        }, targetOrigin);
      });
    }
  });

  startAutoSaveMonitor();
  console.info('[FrivPlus Silksong] Adaptador de saves inicializado.');
})();
