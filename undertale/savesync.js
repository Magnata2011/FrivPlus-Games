/*
 * FrivPlus save adapter for UNDERTALE.
 *
 * This port stores its Emscripten IDBFS save filesystem in:
 *   IndexedDB database: /_savedata
 *   Object store:       FILE_DATA
 *   Database version:   21
 *
 * The adapter only reads and upserts records from that store. It never clears
 * localStorage, deletes IndexedDB data, or removes records absent from a backup.
 */
(function () {
  'use strict';

  var GAME_ID = 'undertale';
  var FORMAT = 'frivplus-undertale-idbfs';
  var VERSION = 1;
  var DB_NAME = '/_savedata';
  var STORE_NAME = 'FILE_DATA';
  var DB_VERSION = 21;
  var SAVE_PREFIX = '/_savedata/';

  var filesystemSyncQueue = Promise.resolve();
  var autoSaveTimer = null;
  var scanInProgress = false;
  var lastSyncedFingerprint = null;
  var pendingAutoFingerprint = null;
  var pendingAutoAt = 0;
  var lastAutoAttemptAt = 0;

  function logWarning(message, error) {
    try {
      console.warn('[FrivPlus UNDERTALE]', message, error || '');
    } catch (_) {}
  }

  function openExistingDatabase() {
    return new Promise(function (resolve, reject) {
      var request;
      var missingDatabase = false;

      try {
        request = window.indexedDB.open(DB_NAME);
      } catch (error) {
        reject(error);
        return;
      }

      request.onupgradeneeded = function (event) {
        // Opening a missing database without a version would create an empty
        // version-1 database. Abort that creation: export must be read-only.
        if (event.oldVersion === 0) {
          missingDatabase = true;
          try {
            event.target.transaction.abort();
          } catch (_) {}
        }
      };

      request.onsuccess = function () {
        var db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.close();
          resolve(null);
          return;
        }
        resolve(db);
      };

      request.onerror = function () {
        if (missingDatabase || (request.error && request.error.name === 'AbortError')) {
          resolve(null);
        } else {
          reject(request.error || new Error('Não foi possível abrir o banco de saves do UNDERTALE.'));
        }
      };
    });
  }

  function openWritableDatabase() {
    return new Promise(function (resolve, reject) {
      var request;

      try {
        // The game itself opens this database at version 21. Creating or
        // upgrading it to the same schema lets restore run before first boot.
        request = window.indexedDB.open(DB_NAME, DB_VERSION);
      } catch (error) {
        reject(error);
        return;
      }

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
          reject(new Error('O banco do UNDERTALE não contém o armazenamento FILE_DATA.'));
          return;
        }
        resolve(db);
      };

      request.onerror = function () {
        reject(request.error || new Error('Não foi possível preparar o banco de saves do UNDERTALE.'));
      };

      request.onblocked = function () {
        reject(new Error('O banco de saves está ocupado por outra aba. Feche outras abas do UNDERTALE e tente novamente.'));
      };
    });
  }

  function getGameFilesystem() {
    if (window.FS && typeof window.FS.syncfs === 'function') return window.FS;
    if (window.Module && window.Module.FS && typeof window.Module.FS.syncfs === 'function') {
      return window.Module.FS;
    }
    return null;
  }

  function flushGameFilesystem() {
    var filesystem = getGameFilesystem();
    if (!filesystem) return Promise.resolve(false);

    var operation = filesystemSyncQueue.then(function () {
      return new Promise(function (resolve, reject) {
        try {
          // IDBFS syncfs(false) flushes the in-memory save filesystem to IDB.
          filesystem.syncfs(false, function (error) {
            if (error) reject(error);
            else resolve(true);
          });
        } catch (error) {
          reject(error);
        }
      });
    });

    filesystemSyncQueue = operation.catch(function () {});
    return operation;
  }

  function readAllRecords() {
    return new Promise(async function (resolve, reject) {
      var db;
      try {
        db = await openExistingDatabase();
        if (!db) {
          resolve([]);
          return;
        }

        var transaction = db.transaction(STORE_NAME, 'readonly');
        var store = transaction.objectStore(STORE_NAME);
        var request = store.openCursor();
        var records = [];

        request.onsuccess = function (event) {
          var cursor = event.target.result;
          if (!cursor) return;

          records.push({
            key: String(cursor.primaryKey),
            value: cursor.value
          });
          cursor.continue();
        };

        request.onerror = function () {
          try { db.close(); } catch (_) {}
          reject(request.error || new Error('Falha ao ler os arquivos de save do UNDERTALE.'));
        };

        transaction.oncomplete = function () {
          db.close();
          resolve(records);
        };

        transaction.onerror = function () {
          var error = transaction.error || new Error('A leitura do banco de saves foi interrompida.');
          try { db.close(); } catch (_) {}
          reject(error);
        };

        transaction.onabort = function () {
          var error = transaction.error || new Error('A leitura do banco de saves foi cancelada.');
          try { db.close(); } catch (_) {}
          reject(error);
        };
      } catch (error) {
        if (db) {
          try { db.close(); } catch (_) {}
        }
        reject(error);
      }
    });
  }

  function normalizeSaveKey(key) {
    if (typeof key !== 'string' || key.indexOf(SAVE_PREFIX) !== 0) return null;

    var relative = key.slice(SAVE_PREFIX.length);
    if (!relative) return null;

    var parts = relative.split('/');
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i] || parts[i] === '.' || parts[i] === '..') return null;
    }

    return key;
  }

  function toUint8Array(value) {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    }
    return null;
  }

  function bytesToBase64(bytes) {
    var binary = '';
    var chunkSize = 0x8000;
    for (var offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunkSize));
    }
    return window.btoa(binary);
  }

  function base64ToBytes(base64) {
    var binary;
    try {
      binary = window.atob(base64);
    } catch (_) {
      throw new Error('Um dos arquivos do backup do UNDERTALE está em formato inválido.');
    }

    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function timestampToNumber(value) {
    var timestamp = value instanceof Date ? value.getTime() : Number(value);
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : Date.now();
  }

  // The previous Undertale script mirrored IDBFS records into localStorage
  // under the "ut" prefix. Keep that legacy snapshot as a fallback, but only
  // import it when the native save store has no actual save files.
  function deserializeLegacyValue(serialized) {
    if (serialized === null || serialized === 'JS:__NULL__') return null;
    if (serialized === 'JS:__UNDEFINED__') return undefined;
    if (typeof serialized !== 'string') return serialized;

    if (serialized.indexOf('AB:') === 0) {
      return base64ToBytes(serialized.slice(3)).buffer;
    }
    if (serialized.indexOf('TA:') === 0) {
      var typed = serialized.slice(3);
      var separator = typed.indexOf(':');
      if (separator < 0) return base64ToBytes(typed);
      var typeName = typed.slice(0, separator);
      var typedBytes = base64ToBytes(typed.slice(separator + 1));
      try {
        var Constructor = window[typeName];
        if (typeof Constructor === 'function' && Constructor.BYTES_PER_ELEMENT) {
          return new Constructor(typedBytes.buffer);
        }
      } catch (_) {}
      return typedBytes;
    }
    if (serialized.indexOf('BL:') === 0) {
      return new Blob([base64ToBytes(serialized.slice(3))], { type: 'application/octet-stream' });
    }
    if (serialized.indexOf('DATE:') === 0) {
      return new Date(Number(serialized.slice(5)));
    }
    if (serialized.indexOf('JS:') === 0) {
      return JSON.parse(serialized.slice(3));
    }
    if (serialized.indexOf('OBJ:') === 0) {
      function revive(value) {
        if (value === null || value === undefined) return value;
        if (typeof value === 'string') return deserializeLegacyValue(value);
        if (Array.isArray(value)) return value.map(revive);
        if (typeof value === 'object') {
          var output = {};
          Object.keys(value).forEach(function (key) {
            output[key] = revive(value[key]);
          });
          return output;
        }
        return value;
      }
      return revive(JSON.parse(serialized.slice(4)));
    }
    return serialized;
  }

  async function migrateLegacyLocalStorageIfNeeded() {
    var currentRecords = await readAllRecords();
    var hasNativeSave = currentRecords.some(function (record) {
      if (!normalizeSaveKey(record.key)) return false;
      var value = record.value;
      var contents = value && value.contents !== undefined ? value.contents : value;
      var bytes = toUint8Array(contents);
      var mode = Number(value && value.mode);
      var isDirectory = Number.isFinite(mode) && (mode & 0xF000) === 0x4000;
      return !!bytes && bytes.length > 0 && !isDirectory;
    });

    if (hasNativeSave) return 0;

    var legacyRecords = [];
    try {
      for (var i = 0; i < window.localStorage.length; i++) {
        var localKey = window.localStorage.key(i);
        if (!localKey || localKey.slice(-4) === '::ts' ||
            localKey.indexOf('ut/_savedata/') !== 0) continue;

        var raw = window.localStorage.getItem(localKey);
        if (raw === null) continue;

        var key = normalizeSaveKey(localKey.slice(2));
        if (!key) continue;

        var value = deserializeLegacyValue(raw);
        var contents = value && value.contents !== undefined ? value.contents : value;
        var bytes = toUint8Array(contents);
        if (!bytes) continue;

        legacyRecords.push({
          key: key,
          value: {
            timestamp: new Date(timestampToNumber(value && value.timestamp)),
            mode: Number.isFinite(Number(value && value.mode))
              ? Number(value.mode)
              : 33206,
            contents: bytes
          }
        });
      }
    } catch (error) {
      logWarning('Não foi possível ler o backup legado do localStorage; os dados originais foram mantidos.', error);
      return 0;
    }

    if (!legacyRecords.length) return 0;

    var db = await openWritableDatabase();
    await new Promise(function (resolve, reject) {
      var transaction;
      try {
        transaction = db.transaction(STORE_NAME, 'readwrite');
        var store = transaction.objectStore(STORE_NAME);
        legacyRecords.forEach(function (record) {
          store.put(record.value, record.key);
        });
      } catch (error) {
        db.close();
        reject(error);
        return;
      }

      transaction.oncomplete = function () {
        db.close();
        resolve();
      };
      transaction.onerror = function () {
        var error = transaction.error || new Error('Falha ao migrar os saves antigos do UNDERTALE.');
        db.close();
        reject(error);
      };
      transaction.onabort = function () {
        var error = transaction.error || new Error('A migração dos saves antigos foi cancelada.');
        db.close();
        reject(error);
      };
    });

    return legacyRecords.length;
  }

  function createSaveData(records) {
    var files = [];
    var hasSaveFile = false;

    records.forEach(function (record) {
      var key = normalizeSaveKey(record.key);
      if (!key) return;

      var value = record.value;
      // IDBFS normally stores { timestamp, mode, contents }. Accept a raw
      // typed-array value as well so an older save record is not discarded.
      var contents = value && value.contents !== undefined ? value.contents : value;
      var bytes = toUint8Array(contents);
      if (!bytes) return;

      var mode = Number.isFinite(Number(value && value.mode))
        ? Number(value.mode)
        : 33206;
      if (bytes.length > 0 && (mode & 0xF000) !== 0x4000) hasSaveFile = true;

      files.push({
        key: key,
        data: bytesToBase64(bytes),
        timestamp: timestampToNumber(value && value.timestamp),
        mode: mode
      });
    });

    if (!files.length || !hasSaveFile) {
      throw new Error('O UNDERTALE ainda não possui arquivos de progresso salvos.');
    }

    files.sort(function (a, b) {
      return a.key.localeCompare(b.key);
    });

    return {
      gameId: GAME_ID,
      format: FORMAT,
      version: VERSION,
      storage: 'emscripten-idbfs',
      database: DB_NAME,
      store: STORE_NAME,
      encoding: 'base64',
      files: files,
      fileCount: files.length
    };
  }

  async function exportSave() {
    if (window.frivPlusUndertaleReady) await window.frivPlusUndertaleReady;
    // If the runtime is already active, flush its in-memory IDBFS state first.
    try {
      await flushGameFilesystem();
    } catch (error) {
      // Continue with the last committed IDB snapshot. This avoids turning a
      // usable backup into a hard failure during runtime startup/shutdown.
      logWarning('Não foi possível sincronizar o filesystem antes da exportação; usando o último snapshot do IndexedDB.', error);
    }

    return createSaveData(await readAllRecords());
  }

  async function importSave(saveData) {
    if (window.frivPlusUndertaleReady) await window.frivPlusUndertaleReady;
    if (!saveData ||
        saveData.gameId !== GAME_ID ||
        saveData.format !== FORMAT ||
        saveData.version !== VERSION ||
        saveData.storage !== 'emscripten-idbfs' ||
        saveData.database !== DB_NAME ||
        saveData.store !== STORE_NAME ||
        saveData.encoding !== 'base64' ||
        !Array.isArray(saveData.files) ||
        !saveData.files.length) {
      throw new Error('Este backup não é compatível com a versão de UNDERTALE do FrivPlus.');
    }

    // Flush any current in-memory changes before applying the selected backup.
    try {
      await flushGameFilesystem();
    } catch (error) {
      logWarning('O filesystem atual não pôde ser sincronizado antes da restauração; os arquivos do backup ainda serão aplicados.', error);
    }

    var prepared = [];
    var seen = Object.create(null);

    saveData.files.forEach(function (file) {
      if (!file || typeof file !== 'object') return;
      var key = normalizeSaveKey(file.key);
      if (!key || seen[key]) return;
      if (typeof file.data !== 'string') return;

      var bytes = base64ToBytes(file.data);
      var timestamp = Number(file.timestamp);
      var mode = Number(file.mode);

      prepared.push({
        key: key,
        value: {
          timestamp: new Date(Number.isFinite(timestamp) && timestamp > 0 ? timestamp : Date.now()),
          mode: Number.isFinite(mode) ? mode : 33206,
          contents: bytes
        }
      });
      seen[key] = true;
    });

    if (!prepared.length) {
      throw new Error('O backup do UNDERTALE não contém arquivos de save válidos.');
    }

    var db = await openWritableDatabase();
    await new Promise(function (resolve, reject) {
      var transaction;
      try {
        transaction = db.transaction(STORE_NAME, 'readwrite');
        var store = transaction.objectStore(STORE_NAME);

        prepared.forEach(function (record) {
          // Upsert only. Existing records not present in this backup are kept.
          store.put(record.value, record.key);
        });
      } catch (error) {
        db.close();
        reject(error);
        return;
      }

      transaction.oncomplete = function () {
        db.close();
        resolve();
      };
      transaction.onerror = function () {
        var error = transaction.error || new Error('Falha ao gravar os arquivos restaurados.');
        db.close();
        reject(error);
      };
      transaction.onabort = function () {
        var error = transaction.error || new Error('A restauração dos saves foi cancelada.');
        db.close();
        reject(error);
      };
    });

    return { reloadRequired: true, fileCount: prepared.length };
  }

  function fingerprintSaveData(saveData) {
    var hash = 2166136261;

    function addText(value) {
      for (var i = 0; i < value.length; i++) {
        hash ^= value.charCodeAt(i) & 255;
        hash = Math.imul(hash, 16777619);
      }
      hash ^= 0;
      hash = Math.imul(hash, 16777619);
    }

    saveData.files.forEach(function (file) {
      addText(file.key);
      addText(file.data);
    });

    return saveData.files.length + ':' + (hash >>> 0).toString(16);
  }

  function getParentOrigin() {
    try {
      if (document.referrer) return new URL(document.referrer).origin;
    } catch (_) {}
    return '*';
  }

  async function scanForAutomaticSave() {
    if (window.frivPlusUndertaleReady) await window.frivPlusUndertaleReady;
    if (scanInProgress) return;
    if (pendingAutoFingerprint && Date.now() - pendingAutoAt < 30000) return;

    scanInProgress = true;
    try {
      try {
        await flushGameFilesystem();
      } catch (error) {
        logWarning('Falha ao sincronizar durante a verificação automática de saves.', error);
      }

      // Read after the flush so the fingerprint represents the newest
      // committed version of the Emscripten filesystem.
      var records = await readAllRecords();
      if (!records.length) return;
      var saveData = createSaveData(records);
      var fingerprint = fingerprintSaveData(saveData);

      if (fingerprint === lastSyncedFingerprint) return;
      if (Date.now() - lastAutoAttemptAt < 10000) return;

      pendingAutoFingerprint = fingerprint;
      pendingAutoAt = Date.now();
      lastAutoAttemptAt = Date.now();

      window.parent.postMessage({
        type: 'frivplus:auto-save',
        gameId: GAME_ID,
        requestId: 'undertale-auto-' + Date.now(),
        fingerprint: fingerprint,
        slotName: 'Principal',
        saveData: saveData
      }, getParentOrigin());
    } catch (error) {
      // No save database yet is normal during the game's loading sequence.
      if (!(error && error.message && error.message.indexOf('não possui arquivos') !== -1)) {
        logWarning('Não foi possível verificar o salvamento automático do UNDERTALE.', error);
      }
    } finally {
      scanInProgress = false;
    }
  }

  function startAutoSaveMonitor() {
    if (autoSaveTimer) return;
    window.setTimeout(scanForAutomaticSave, 3000);
    autoSaveTimer = window.setInterval(scanForAutomaticSave, 6000);
  }

  window.frivPlusUndertaleReady = (async function () {
    try {
      var migratedCount = await migrateLegacyLocalStorageIfNeeded();
      if (migratedCount) {
        console.info('[FrivPlus UNDERTALE] Snapshot legado recuperado:', migratedCount, 'arquivo(s).');
      }
      return true;
    } catch (error) {
      // Never block the game boot because of an old optional mirror. Its data
      // remains in localStorage and can be inspected/recovered separately.
      logWarning('A migração automática do backup legado falhou; o jogo continuará sem apagar os dados antigos.', error);
      return false;
    }
  })();

  window.frivPlusSaveAdapter = {
    exportSave: exportSave,
    importSave: importSave,
    startAutoSaveMonitor: startAutoSaveMonitor
  };

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent || !event.data || typeof event.data !== 'object') return;

    var message = event.data;
    if (message.gameId !== GAME_ID || typeof message.requestId !== 'string') return;

    var targetOrigin = event.origin && event.origin !== 'null' ? event.origin : '*';

    if (message.type === 'frivplus:auto-save-ack') {
      if (message.fingerprint === pendingAutoFingerprint) {
        if (message.success === true) {
          lastSyncedFingerprint = pendingAutoFingerprint;
        }
        pendingAutoFingerprint = null;
        pendingAutoAt = 0;
      }
      return;
    }

    if (message.type === 'frivplus:save-request') {
      exportSave().then(function (saveData) {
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
          error: error instanceof Error ? error.message : 'Falha ao exportar os saves do UNDERTALE.'
        }, targetOrigin);
      });
      return;
    }

    if (message.type === 'frivplus:restore-request') {
      importSave(message.saveData).then(function (result) {
        window.parent.postMessage({
          type: 'frivplus:restore-response',
          gameId: GAME_ID,
          requestId: message.requestId,
          success: true,
          fileCount: result.fileCount
        }, targetOrigin);
        window.setTimeout(function () {
          window.location.reload();
        }, 700);
      }).catch(function (error) {
        window.parent.postMessage({
          type: 'frivplus:restore-response',
          gameId: GAME_ID,
          requestId: message.requestId,
          success: false,
          error: error instanceof Error ? error.message : 'Falha ao restaurar os saves do UNDERTALE.'
        }, targetOrigin);
      });
    }
  });

  // Start scanning early; before the first save database exists, scans are no-ops.
  startAutoSaveMonitor();
  console.info('[FrivPlus UNDERTALE] Adaptador de saves inicializado.');
})();