(() => {
  "use strict";

  const FORMAT = "frivplus-minecraft-backup";
  const FORMAT_VERSION = 1;
  const CLOUD_FORMAT = "frivplus-minecraft-cloud";
  const CLOUD_VERSION = 1;
  const GAME_ID = "minecraft";
  const MAX_CLOUD_JSON_BYTES = 100 * 1024 * 1024;
  const AUTO_SAVE_INTERVAL_MS = 8000;
  // O EaglercraftX pode usar nomes de IndexedDB diferentes entre builds. Como o jogo roda em uma origem dedicada, incluímos todos os bancos dessa origem, exceto bancos próprios do FrivPlus/Supabase.
  const isGameDatabaseName = (name) => typeof name === "string" && /^[a-z0-9._-]{1,128}$/i.test(name) && !/(?:frivplus|supabase)/i.test(name);
  const STORAGE_KEY_PATTERN = /(?:eaglercraft|minecraft)/i;
  const TRUSTED_PARENT_ORIGINS = new Set(["https://frivplus.vercel.app"]);
  const LAST_SYNC_KEY = "frivplus:minecraft:last-synced-at";
  const DIRTY_KEY = "frivplus:minecraft:dirty-at";
  const MERGE_PENDING_KEY = "frivplus:minecraft:merge-pending";
  let cloudSyncResolved = false;
  let saveWorker = null;
  let workerRequestSequence = 0;
  let mutationVersion = 0;
  let hooksInstalled = false;
  const watchedTransactions = new WeakSet();
  const workerRequests = new Map();

  const statusNode = document.getElementById("fp-save-status");
  const storageNode = document.getElementById("fp-storage-status");
  const dialog = document.getElementById("fp-save-dialog");
  const openButton = document.getElementById("fp-save-open");
  const closeButton = document.getElementById("fp-save-close");
  const exportButton = document.getElementById("fp-save-export");
  const importButton = document.getElementById("fp-save-import");
  const fileInput = document.getElementById("fp-save-file");

  if (!statusNode || !storageNode || !dialog || !openButton || !closeButton || !exportButton || !importButton || !fileInput) {
    console.error("FrivPlus Save Manager: elementos de interface ausentes.");
    return;
  }

  const setStatus = (message, isError = false) => {
    statusNode.textContent = message;
    statusNode.dataset.state = isError ? "error" : "normal";
  };

  const requestResult = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Falha ao acessar o armazenamento do navegador."));
  });

  const transactionDone = (transaction) => new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error("A transação de armazenamento falhou."));
    transaction.onabort = () => reject(transaction.error || new Error("A transação de armazenamento foi cancelada."));
  });

  const bytesToBase64 = (bytes) => {
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
    }
    return btoa(binary);
  };

  const base64ToBytes = (base64) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  };

  const encodeValue = async (value, ancestors = new WeakSet()) => {
    if (value === undefined) return { __fpType: "Undefined" };
    if (typeof value === "bigint") return { __fpType: "BigInt", value: value.toString() };
    if (value === null || typeof value !== "object") return value;
    if (ancestors.has(value)) throw new Error("Um registro contém referências circulares e não pode ser exportado com segurança.");

    if (value instanceof Date) return { __fpType: "Date", value: value.toISOString() };
    if (value instanceof ArrayBuffer) return { __fpType: "ArrayBuffer", data: bytesToBase64(new Uint8Array(value)) };
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      return { __fpType: "TypedArray", name: value.constructor.name, data: bytesToBase64(bytes) };
    }
    if (typeof Blob !== "undefined" && value instanceof Blob) {
      return { __fpType: "Blob", mime: value.type, data: bytesToBase64(new Uint8Array(await value.arrayBuffer())) };
    }
    if (value instanceof RegExp) return { __fpType: "RegExp", source: value.source, flags: value.flags };

    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        const result = [];
        for (const item of value) result.push(await encodeValue(item, ancestors));
        return result;
      }
      if (value instanceof Map) {
        const entries = [];
        for (const [key, item] of value.entries()) entries.push([await encodeValue(key, ancestors), await encodeValue(item, ancestors)]);
        return { __fpType: "Map", entries };
      }
      if (value instanceof Set) {
        const entries = [];
        for (const item of value.values()) entries.push(await encodeValue(item, ancestors));
        return { __fpType: "Set", entries };
      }
      const result = {};
      for (const [key, item] of Object.entries(value)) result[key] = await encodeValue(item, ancestors);
      return result;
    } finally {
      ancestors.delete(value);
    }
  };

  const typedArrayConstructors = {
    Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
    Int32Array, Uint32Array, Float32Array, Float64Array, DataView,
    ...(typeof BigInt64Array !== "undefined" ? { BigInt64Array } : {}),
    ...(typeof BigUint64Array !== "undefined" ? { BigUint64Array } : {})
  };

  const decodeValue = async (value) => {
    if (Array.isArray(value)) {
      const result = [];
      for (const item of value) result.push(await decodeValue(item));
      return result;
    }
    if (!value || typeof value !== "object") return value;

    switch (value.__fpType) {
      case "Undefined": return undefined;
      case "BigInt": return BigInt(value.value);
      case "Date": return new Date(value.value);
      case "ArrayBuffer": {
        const bytes = base64ToBytes(value.data);
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
      case "TypedArray": {
        const Constructor = typedArrayConstructors[value.name];
        if (!Constructor) throw new Error(`Tipo binário não suportado no backup: ${value.name}`);
        const bytes = base64ToBytes(value.data);
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        return value.name === "DataView" ? new DataView(buffer) : new Constructor(buffer);
      }
      case "Blob": return new Blob([base64ToBytes(value.data)], { type: value.mime || "application/octet-stream" });
      case "RegExp": return new RegExp(value.source, value.flags);
      case "Map": {
        const map = new Map();
        for (const [key, item] of value.entries) map.set(await decodeValue(key), await decodeValue(item));
        return map;
      }
      case "Set": {
        const set = new Set();
        for (const item of value.entries) set.add(await decodeValue(item));
        return set;
      }
      default: {
        const result = {};
        for (const [key, item] of Object.entries(value)) result[key] = await decodeValue(item);
        return result;
      }
    }
  };

  const isTrustedParentOrigin = (origin) => {
    if (TRUSTED_PARENT_ORIGINS.has(origin)) return true;
    try {
      const url = new URL(origin);
      return url.protocol === "https:" && url.hostname.startsWith("frivplus-") && url.hostname.endsWith("-magnata9.vercel.app");
    } catch {
      return false;
    }
  };

  const getDatabaseNames = async () => {
    if (typeof indexedDB.databases !== "function") {
      throw new Error("Este navegador não permite listar os bancos de dados necessários para criar um backup completo. Atualize o navegador e tente novamente.");
    }
    const databases = await indexedDB.databases();
    return databases
      .filter((database) => isGameDatabaseName(database.name))
      .map((database) => ({ name: database.name, version: database.version || 1 }));
  };

  const openExistingDatabase = async (name) => {
    const request = indexedDB.open(name);
    const db = await requestResult(request);
    if (!db.objectStoreNames.length) {
      db.close();
      return null;
    }
    return db;
  };

  const exportDatabase = async ({ name, version }) => {
    const db = await openExistingDatabase(name);
    if (!db) return null;

    try {
      const storeNames = Array.from(db.objectStoreNames);
      const transaction = db.transaction(storeNames, "readonly");
      const done = transactionDone(transaction);
      const rawStores = storeNames.map((storeName) => {
        const store = transaction.objectStore(storeName);
        const keyRequest = store.getAllKeys();
        const valueRequest = store.getAll();
        const indexes = Array.from(store.indexNames).map((indexName) => {
          const index = store.index(indexName);
          return {
            name: index.name,
            keyPath: index.keyPath,
            unique: index.unique,
            multiEntry: index.multiEntry
          };
        });
        return Promise.all([requestResult(keyRequest), requestResult(valueRequest)]).then(([keys, values]) => ({
          name: storeName,
          keyPath: store.keyPath,
          autoIncrement: store.autoIncrement,
          indexes,
          keys,
          values
        }));
      });
      const resolvedStores = await Promise.all(rawStores);
      await done;

      const stores = [];
      for (const store of resolvedStores) {
        if (store.keys.length !== store.values.length) throw new Error(`Não foi possível ler todos os registros de ${name}/${store.name}.`);
        const records = [];
        for (let index = 0; index < store.keys.length; index += 1) {
          records.push({ key: await encodeValue(store.keys[index]), value: await encodeValue(store.values[index]) });
        }
        stores.push({
          name: store.name,
          keyPath: store.keyPath,
          autoIncrement: store.autoIncrement,
          indexes: store.indexes,
          records
        });
      }
      return { name, version, stores };
    } finally {
      db.close();
    }
  };

  const exportProfileStorage = () => {
    const entries = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key && STORAGE_KEY_PATTERN.test(key) && !key.startsWith("frivplus:minecraft:")) entries.push({ key, value: localStorage.getItem(key) });
    }
    return entries;
  };

  const createBackupObject = async () => {
    const names = await getDatabaseNames();
    const databases = [];
    for (const database of names) {
      const snapshot = await exportDatabase(database);
      if (snapshot) databases.push(snapshot);
    }
    return {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      game: "EaglercraftX 1.20.6 WASM-GC",
      createdAt: new Date().toISOString(),
      profileStorage: exportProfileStorage(),
      databases
    };
  };

  const compressJson = async (json) => {
    const source = new Blob([json], { type: "application/json;charset=utf-8" });
    if (typeof CompressionStream === "undefined") return { blob: source, extension: "json" };
    const compressedStream = source.stream().pipeThrough(new CompressionStream("gzip"));
    return { blob: await new Response(compressedStream).blob(), extension: "json.gz" };
  };

  const createBackupFile = async () => {
    const backup = await createBackupObject();
    const json = JSON.stringify(backup);
    const { blob, extension } = await compressJson(json);
    const date = new Date().toISOString().replace(/[:.]/g, "-");
    return { backup, blob, filename: `frivplus-minecraft-1.20.6-${date}.backup.${extension}` };
  };

  const createSaveWorker = () => {
    if (saveWorker) return saveWorker;
    saveWorker = new Worker(new URL("frivplus-save-worker.js", document.baseURI), { name: "FrivPlus Minecraft saves" });
    saveWorker.addEventListener("message", (event) => {
      const message = event.data;
      if (!message || typeof message.id !== "string") return;
      const pending = workerRequests.get(message.id);
      if (!pending) return;
      workerRequests.delete(message.id);
      if (message.success) pending.resolve(message.result);
      else pending.reject(new Error(message.error || "Falha ao processar o salvamento Minecraft."));
    });
    saveWorker.addEventListener("error", (event) => {
      const error = new Error(event.message || "O worker de salvamento Minecraft falhou.");
      for (const pending of workerRequests.values()) pending.reject(error);
      workerRequests.clear();
      saveWorker = null;
    });
    return saveWorker;
  };

  const runSaveWorker = (action, payload = {}, transfer = []) => new Promise((resolve, reject) => {
    const id = "mc-" + (++workerRequestSequence) + "-" + Date.now();
    workerRequests.set(id, { resolve, reject });
    try { createSaveWorker().postMessage({ id, action, ...payload }, transfer); }
    catch (error) { workerRequests.delete(id); reject(error); }
  });

  const createCloudSaveFile = async () => {
    const result = await runSaveWorker("export", { profileStorage: exportProfileStorage() });
    const saveFile = result && result.saveFile;
    if (!(saveFile instanceof Blob) || saveFile.type !== "application/json") {
      throw new Error("O worker não retornou um arquivo de salvamento válido do Minecraft.");
    }
    if (saveFile.size > MAX_CLOUD_JSON_BYTES) {
      throw new Error("O salvamento do Minecraft ultrapassa o limite atual de 100 MB da nuvem.");
    }
    return saveFile;
  };

  const decodeCloudSaveData = async (saveData) => {
    if (!saveData || typeof saveData !== "object" ||
        saveData.gameId !== GAME_ID ||
        saveData.format !== CLOUD_FORMAT ||
        saveData.version !== CLOUD_VERSION ||
        (saveData.encoding !== "gzip-base64" && saveData.encoding !== "json-base64") ||
        typeof saveData.data !== "string" || !saveData.data.length) {
      throw new Error("Este salvamento do Minecraft não é compatível com o FrivPlus.");
    }

    const bytes = base64ToBytes(saveData.data);
    let buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

    if (saveData.encoding === "gzip-base64") {
      if (typeof DecompressionStream === "undefined") {
        throw new Error("Este navegador não consegue descompactar o salvamento do Minecraft.");
      }
      const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
      buffer = await new Response(stream).arrayBuffer();
    }

    const backup = JSON.parse(new TextDecoder().decode(buffer));
    if (!backup || backup.format !== FORMAT || backup.formatVersion !== FORMAT_VERSION ||
        !Array.isArray(backup.databases) || !Array.isArray(backup.profileStorage)) {
      throw new Error("O conteúdo do salvamento do Minecraft está inválido ou incompleto.");
    }

    return backup;
  };

  const exportSave = async () => {
    const snapshotMutationVersion = mutationVersion;
    const saveFile = await createCloudSaveFile();
    return { saveFile, slotName: "Mundos e perfil", mutationVersion: snapshotMutationVersion };
  };

  const importSave = async (saveData, options = {}) => {
    const dirtyValue = localStorage.getItem(DIRTY_KEY);
    const dirtyTimestamp = dirtyValue
      ? (/^\d+$/.test(dirtyValue) ? Number(dirtyValue) : Date.parse(dirtyValue) || 0)
      : 0;
    const lastSyncValue = localStorage.getItem(LAST_SYNC_KEY);
    const lastSyncTimestamp = lastSyncValue ? Date.parse(lastSyncValue) || 0 : 0;
    // Never overwrite a write that occurred after the host compared local and cloud state.
    const mergeOnly = options.mergeOnly === true || (dirtyTimestamp > 0 && dirtyTimestamp > lastSyncTimestamp);
    const payload = saveData instanceof ArrayBuffer ? { buffer: saveData } : { saveData };
    const transfer = saveData instanceof ArrayBuffer ? [saveData] : [];
    const result = await runSaveWorker("restore", { ...payload, mergeOnly }, transfer);
    if (Array.isArray(result.profileStorage)) {
      for (const entry of result.profileStorage) {
        if (!entry || typeof entry.key !== "string" || !STORAGE_KEY_PATTERN.test(entry.key) ||
            entry.key.startsWith("frivplus:minecraft:") || typeof entry.value !== "string") continue;
        if (!mergeOnly || localStorage.getItem(entry.key) === null) localStorage.setItem(entry.key, entry.value);
      }
    }
    const savedAt = typeof options.savedAt === "string" && Number.isFinite(Date.parse(options.savedAt)) ? options.savedAt : new Date().toISOString();
    localStorage.setItem(LAST_SYNC_KEY, savedAt);
    if (mergeOnly) {
      localStorage.setItem(DIRTY_KEY, String(Date.now()));
      localStorage.setItem(MERGE_PENDING_KEY, "true");
    } else {
      localStorage.removeItem(DIRTY_KEY);
      localStorage.removeItem(MERGE_PENDING_KEY);
    }
    return result;
  };

  const downloadBackup = async () => {
    exportButton.disabled = true;
    importButton.disabled = true;
    setStatus("Preparando backup dos perfis e mundos...");
    try {
      const { backup, blob, filename } = await createBackupFile();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      const worlds = backup.databases.reduce((total, database) => total + database.stores.reduce((count, store) => count + store.records.length, 0), 0);
      setStatus(`Backup criado: ${backup.profileStorage.length} dados de perfil/configuração e ${worlds} registros de armazenamento em ${backup.databases.length} banco(s).`);
      return { backup, blob, filename };
    } catch (error) {
      console.error("FrivPlus Save Manager: exportação falhou", error);
      setStatus(error.message || "Não foi possível criar o backup.", true);
      throw error;
    } finally {
      exportButton.disabled = false;
      importButton.disabled = false;
    }
  };

  const readBackupFile = async (file) => {
    let buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      if (typeof DecompressionStream === "undefined") throw new Error("Este navegador não consegue abrir backups compactados. Atualize o navegador.");
      const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
      buffer = await new Response(stream).arrayBuffer();
    }
    const backup = JSON.parse(new TextDecoder().decode(buffer));
    if (!backup || backup.format !== FORMAT || backup.formatVersion !== FORMAT_VERSION || !Array.isArray(backup.databases) || !Array.isArray(backup.profileStorage)) {
      throw new Error("O arquivo não é um backup compatível do Minecraft 1.20.6 do FrivPlus.");
    }
    return backup;
  };

  const normalizeKeyPath = (keyPath) => Array.isArray(keyPath) ? JSON.stringify(keyPath) : keyPath;

  const getStoreSchema = (db) => {
    const transaction = db.transaction(Array.from(db.objectStoreNames), "readonly");
    const schema = Array.from(db.objectStoreNames).map((storeName) => {
      const store = transaction.objectStore(storeName);
      return {
        name: store.name,
        keyPath: store.keyPath,
        autoIncrement: store.autoIncrement,
        indexes: Array.from(store.indexNames).map((indexName) => {
          const index = store.index(indexName);
          return { name: index.name, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry };
        }).sort((a, b) => a.name.localeCompare(b.name))
      };
    });
    return schema;
  };

  const schemasMatch = (existing, incoming) => {
    if (existing.length !== incoming.length) return false;
    const byName = new Map(existing.map((store) => [store.name, store]));
    return incoming.every((store) => {
      const current = byName.get(store.name);
      if (!current || normalizeKeyPath(current.keyPath) !== normalizeKeyPath(store.keyPath) || current.autoIncrement !== store.autoIncrement) return false;
      const a = [...current.indexes].sort((x, y) => x.name.localeCompare(y.name));
      const b = [...store.indexes].sort((x, y) => x.name.localeCompare(y.name));
      return JSON.stringify(a) === JSON.stringify(b);
    });
  };

  const openForRestore = async (snapshot) => {
    const existingDatabases = await indexedDB.databases();
    const exists = existingDatabases.some((database) => database.name === snapshot.name);
    return new Promise((resolve, reject) => {
    const request = exists
      ? indexedDB.open(snapshot.name)
      : indexedDB.open(snapshot.name, Math.max(1, Number(snapshot.version) || 1));
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const store of snapshot.stores) {
        if (db.objectStoreNames.contains(store.name)) continue;
        const objectStore = db.createObjectStore(store.name, {
          keyPath: store.keyPath === null ? null : store.keyPath,
          autoIncrement: Boolean(store.autoIncrement)
        });
        for (const index of store.indexes || []) {
          objectStore.createIndex(index.name, index.keyPath, {
            unique: Boolean(index.unique),
            multiEntry: Boolean(index.multiEntry)
          });
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error(`Não foi possível abrir o banco ${snapshot.name}.`));
    request.onblocked = () => reject(new Error(`Feche outras abas do Minecraft antes de restaurar o banco ${snapshot.name}.`));
    });
  };

  const restoreDatabase = async (snapshot) => {
    if (!snapshot || !isGameDatabaseName(snapshot.name) || !Array.isArray(snapshot.stores)) {
      throw new Error("O backup contém um banco de dados não permitido ou inválido.");
    }
    const db = await openForRestore(snapshot);
    try {
      if (!snapshot.stores.length) return;
      const existingSchema = getStoreSchema(db);
      if (!schemasMatch(existingSchema, snapshot.stores)) {
        throw new Error(`A estrutura do banco ${snapshot.name} é diferente da estrutura do backup. Nenhum dado desse banco foi alterado.`);
      }

      // Decode values before opening the read/write transaction. Awaiting Blob or
      // binary conversions inside an IndexedDB transaction can make it inactive.
      const decodedStores = [];
      for (const storeSnapshot of snapshot.stores) {
        const records = [];
        for (const record of storeSnapshot.records) {
          records.push({ key: await decodeValue(record.key), value: await decodeValue(record.value) });
        }
        decodedStores.push({ ...storeSnapshot, records });
      }

      const storeNames = decodedStores.map((store) => store.name);
      const transaction = db.transaction(storeNames, "readwrite");
      const done = transactionDone(transaction);
      for (const storeSnapshot of decodedStores) {
        const store = transaction.objectStore(storeSnapshot.name);
        store.clear();
        for (const record of storeSnapshot.records) {
          if (store.keyPath === null) store.put(record.value, record.key);
          else store.put(record.value);
        }
      }
      await done;
    } finally {
      db.close();
    }
  };

  const restoreBackup = async (backup) => {
    importButton.disabled = true;
    exportButton.disabled = true;
    setStatus("Restaurando dados do backup...");
    try {
      for (const database of backup.databases) await restoreDatabase(database);
      for (const entry of backup.profileStorage) {
        if (typeof entry.key !== "string" || !STORAGE_KEY_PATTERN.test(entry.key) || typeof entry.value !== "string") continue;
        localStorage.setItem(entry.key, entry.value);
      }
      const recordCount = backup.databases.reduce((total, database) => total + database.stores.reduce((count, store) => count + store.records.length, 0), 0);
      setStatus(`Restauração concluída: ${backup.profileStorage.length} dados de perfil/configuração e ${recordCount} registros. Recarregue o jogo para aplicar o perfil.`);
      return true;
    } catch (error) {
      console.error("FrivPlus Save Manager: restauração falhou", error);
      setStatus(error.message || "Não foi possível restaurar o backup.", true);
      throw error;
    } finally {
      importButton.disabled = false;
      exportButton.disabled = false;
    }
  };

  const autoSaveState = {
    timer: null,
    running: false,
    armed: false,
    arming: false,
    interactionSeen: false,
    lastFingerprint: null,
    pendingFingerprint: null,
    pendingMutationVersion: null,
    pendingAt: 0,
    lastAttemptAt: 0
  };

  const hashText = (text) => {
    let hash = 2166136261;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index) & 0xff;
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  };

  const getCloudMarkerState = () => ({
    lastSyncedAt: localStorage.getItem(LAST_SYNC_KEY),
    localDirtyAt: localStorage.getItem(DIRTY_KEY),
    mergePending: localStorage.getItem(MERGE_PENDING_KEY) === "true"
  });

  const inspectCloudState = () => runSaveWorker("inspect", { profileStorage: exportProfileStorage() });

  const markCloudSaveSynced = (savedAt, clearDirty = true) => {
    const timestamp = typeof savedAt === "string" && Number.isFinite(Date.parse(savedAt)) ? savedAt : new Date().toISOString();
    localStorage.setItem(LAST_SYNC_KEY, timestamp);
    if (clearDirty) {
      localStorage.removeItem(DIRTY_KEY);
      localStorage.removeItem(MERGE_PENDING_KEY);
    }
  };

  const markLocalSaveDirty = () => {
    // Ignore writes made while the game is booting. Autosave is armed only
    // after the player interacts with the game and a fresh baseline is captured.
    if (!autoSaveState.armed) return;
    mutationVersion += 1;
    localStorage.setItem(DIRTY_KEY, String(Date.now()));
    if (!autoSaveState.pendingFingerprint) autoSaveState.lastFingerprint = null;
    if (cloudSyncResolved) window.setTimeout(() => { void scanForAutomaticSave(); }, 1400);
  };

  const installAutoSaveChangeHooks = () => {
    if (hooksInstalled) return;
    hooksInstalled = true;

    if (typeof IDBObjectStore !== "undefined") {
      ["put", "add", "delete", "clear"].forEach((methodName) => {
        const original = IDBObjectStore.prototype[methodName];
        if (typeof original !== "function" || original.__frivPlusWrapped) return;
        const wrapped = function (...args) {
          const request = original.apply(this, args);
          try {
            const transaction = this.transaction;
            const name = transaction && transaction.db && transaction.db.name;
            if (isGameDatabaseName(name) &&
                transaction.mode === "readwrite" && !watchedTransactions.has(transaction)) {
              watchedTransactions.add(transaction);
              transaction.addEventListener("complete", markLocalSaveDirty, { once: true });
            }
          } catch (error) {
            console.warn("[FrivPlus Minecraft] Não foi possível observar uma gravação IndexedDB.", error);
          }
          return request;
        };
        Object.defineProperty(wrapped, "__frivPlusWrapped", { value: true });
        IDBObjectStore.prototype[methodName] = wrapped;
      });
    }

    if (typeof Storage !== "undefined") {
      const prototype = Storage.prototype;
      ["setItem", "removeItem"].forEach((methodName) => {
        const original = prototype[methodName];
        if (typeof original !== "function" || original.__frivPlusWrapped) return;
        const wrapped = function (key, ...args) {
          const result = original.call(this, key, ...args);
          if (this === localStorage && typeof key === "string" &&
              STORAGE_KEY_PATTERN.test(key) && !key.startsWith("frivplus:minecraft:")) {
            markLocalSaveDirty();
          }
          return result;
        };
        Object.defineProperty(wrapped, "__frivPlusWrapped", { value: true });
        prototype[methodName] = wrapped;
      });
      const originalClear = prototype.clear;
      if (typeof originalClear === "function" && !originalClear.__frivPlusWrapped) {
        const wrappedClear = function () {
          const containsGameData = this === localStorage &&
            Array.from({ length: this.length }, (_, index) => this.key(index))
              .some((key) => key && STORAGE_KEY_PATTERN.test(key) && !key.startsWith("frivplus:minecraft:"));
          const result = originalClear.call(this);
          if (containsGameData) markLocalSaveDirty();
          return result;
        };
        Object.defineProperty(wrappedClear, "__frivPlusWrapped", { value: true });
        prototype.clear = wrappedClear;
      }
    }
  };

  const getAutoSaveFingerprint = async () => {
    const databases = await getDatabaseNames();
    const parts = [];

    for (const database of databases) {
      const db = await openExistingDatabase(database.name);
      if (!db) continue;
      try {
        const transaction = db.transaction(Array.from(db.objectStoreNames), "readonly");
        const done = transactionDone(transaction);
        const storeParts = Array.from(db.objectStoreNames).map((storeName) => {
          const store = transaction.objectStore(storeName);
          const countRequest = store.count();
          return requestResult(countRequest).then((count) => `${storeName}:${count}`);
        });
        const counts = await Promise.all(storeParts);
        await done;
        parts.push(`${database.name}@${database.version}[${counts.sort().join(",")}]`);
      } finally {
        db.close();
      }
    }

    const storageEstimate = navigator.storage && typeof navigator.storage.estimate === "function"
      ? await navigator.storage.estimate()
      : null;
    const profileSignature = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key && STORAGE_KEY_PATTERN.test(key) && !key.startsWith("frivplus:minecraft:")) {
        profileSignature.push(`${key}:${localStorage.getItem(key) || ""}`);
      }
    }

    return hashText(JSON.stringify({
      databases: parts.sort(),
      usage: Number(storageEstimate?.usage || 0),
      profile: profileSignature.sort()
    }));
  };

  const getParentOrigin = () => {
    try {
      if (!document.referrer) return null;
      const origin = new URL(document.referrer).origin;
      return isTrustedParentOrigin(origin) ? origin : null;
    } catch (_) { return null; }
  };

  const postAutoSave = async (fingerprint) => {
    if (autoSaveState.pendingFingerprint) return;
    if (Date.now() - autoSaveState.lastAttemptAt < 15000) return;

    const snapshotMutationVersion = mutationVersion;
    const save = await exportSave();
    autoSaveState.pendingFingerprint = fingerprint;
    autoSaveState.pendingMutationVersion = snapshotMutationVersion;
    autoSaveState.pendingAt = Date.now();
    autoSaveState.lastAttemptAt = Date.now();

    const parentOrigin = getParentOrigin();
    if (parentOrigin && window.parent && window.parent !== window) {
      window.parent.postMessage({
        type: "frivplus:auto-save",
        gameId: GAME_ID,
        requestId: `minecraft-auto-${Date.now()}`,
        fingerprint,
        slotName: save.slotName || "Mundos e perfil",
        saveFile: save.saveFile
      }, getParentOrigin());
    }
  };

  const scanForAutomaticSave = async () => {
    if (!cloudSyncResolved || !autoSaveState.armed || autoSaveState.running || autoSaveState.pendingFingerprint) return;
    autoSaveState.running = true;
    try {
      const fingerprint = await getAutoSaveFingerprint();
      if (fingerprint === autoSaveState.lastFingerprint) return;
      if (!localStorage.getItem(DIRTY_KEY)) localStorage.setItem(DIRTY_KEY, String(Date.now()));
      await postAutoSave(fingerprint);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/não possui|não encontrado|compatível|100 MB/i.test(message)) {
        console.warn("[FrivPlus Minecraft] Falha no salvamento automático:", error);
      }
    } finally {
      autoSaveState.running = false;
    }
  };

  const armAutoSaveAfterUserInteraction = async () => {
    if (!cloudSyncResolved || !autoSaveState.interactionSeen ||
        autoSaveState.armed || autoSaveState.arming) return;

    autoSaveState.arming = true;
    try {
      // Establish the baseline after the user's first interaction. Any writes
      // performed by the initial game boot are therefore never uploaded.
      autoSaveState.lastFingerprint = await getAutoSaveFingerprint();
      autoSaveState.armed = true;
      document.removeEventListener("pointerdown", handleAutoSaveUserInteraction, true);
      document.removeEventListener("keydown", handleAutoSaveUserInteraction, true);
    } catch (error) {
      console.warn("[FrivPlus Minecraft] Não foi possível iniciar o monitor de progresso:", error);
    } finally {
      autoSaveState.arming = false;
    }
  };

  const handleAutoSaveUserInteraction = () => {
    autoSaveState.interactionSeen = true;
    void armAutoSaveAfterUserInteraction();
  };

  const startAutoSaveMonitor = () => {
    if (autoSaveState.timer) return;
    installAutoSaveChangeHooks();
    document.addEventListener("pointerdown", handleAutoSaveUserInteraction, true);
    document.addEventListener("keydown", handleAutoSaveUserInteraction, true);
    window.setTimeout(scanForAutomaticSave, 6000);
    autoSaveState.timer = window.setInterval(scanForAutomaticSave, AUTO_SAVE_INTERVAL_MS);
  };

  const stopAutoSaveMonitor = () => {
    if (!autoSaveState.timer) return;
    window.clearInterval(autoSaveState.timer);
    autoSaveState.timer = null;
  };

  const handleImportFile = async (file) => {
    importButton.disabled = true;
    exportButton.disabled = true;
    setStatus("Verificando o arquivo de backup...");
    try {
      const backup = await readBackupFile(file);
      const worldCount = backup.databases.reduce((total, database) => total + database.stores.reduce((count, store) => count + store.records.length, 0), 0);
      const created = backup.createdAt ? new Date(backup.createdAt).toLocaleString() : "data desconhecida";
      const confirmed = window.confirm(
        `Restaurar backup de ${created}?\n\n` +
        `• ${backup.profileStorage.length} dados de perfil/configuração\n` +
        `• ${worldCount} registros de mundo/armazenamento\n\n` +
        "Os dados atuais dos bancos incluídos no backup serão substituídos. Faça um backup atual antes de continuar."
      );
      if (!confirmed) {
        setStatus("Restauração cancelada. Seus dados atuais foram mantidos.");
        return;
      }
      await restoreBackup(backup);
    } catch (error) {
      setStatus(error.message || "Falha ao importar o backup.", true);
    } finally {
      importButton.disabled = false;
      exportButton.disabled = false;
      fileInput.value = "";
    }
  };

  const refreshStorageStatus = async () => {
    try {
      let persistent = false;
      if (navigator.storage && typeof navigator.storage.persist === "function") {
        persistent = await navigator.storage.persist();
      }
      let estimate = null;
      if (navigator.storage && typeof navigator.storage.estimate === "function") estimate = await navigator.storage.estimate();
      const details = [];
      details.push(persistent ? "armazenamento persistente autorizado" : "armazenamento gerenciado pelo navegador");
      if (estimate && Number.isFinite(estimate.usage)) {
        details.push(`${(estimate.usage / (1024 * 1024)).toFixed(1)} MiB usados`);
      }
      storageNode.textContent = details.join(" · ");
    } catch (error) {
      storageNode.textContent = "Salvamento local ativo; a persistência depende das configurações do navegador.";
      console.warn("FrivPlus Save Manager: não foi possível consultar a persistência", error);
    }
  };

  openButton.addEventListener("click", () => {
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  });
  closeButton.addEventListener("click", () => dialog.close());
  exportButton.addEventListener("click", () => { void downloadBackup(); });
  importButton.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const file = fileInput.files && fileInput.files[0];
    if (file) void handleImportFile(file);
  });

  window.addEventListener("keydown", (event) => {
    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      openButton.click();
    }
  });

  window.addEventListener("message", async (event) => {
    if (event.source !== window.parent || !isTrustedParentOrigin(event.origin)) return;
    const message = event.data;
    if (!message || typeof message !== "object" || typeof message.requestId !== "string") return;

    if (message.type === "frivplus:auto-save-ack" && message.gameId === GAME_ID) {
      if (message.fingerprint === autoSaveState.pendingFingerprint) {
        if (message.success === true) {
          if (mutationVersion === autoSaveState.pendingMutationVersion) {
            autoSaveState.lastFingerprint = autoSaveState.pendingFingerprint;
            markCloudSaveSynced(message.savedAt);
          } else {
            autoSaveState.lastFingerprint = null;
            markCloudSaveSynced(message.savedAt, false);
            localStorage.setItem(DIRTY_KEY, String(Date.now()));
            window.setTimeout(scanForAutomaticSave, 1600);
          }
        }
        autoSaveState.pendingFingerprint = null;
        autoSaveState.pendingMutationVersion = null;
        autoSaveState.pendingAt = 0;
      }
      return;
    }

    if (message.type === "frivplus:cloud-sync-check" && message.gameId === GAME_ID) {
      try {
        const local = await inspectCloudState();
        event.source.postMessage({ type: "frivplus:cloud-sync-status", gameId: GAME_ID, requestId: message.requestId, ...local, ...getCloudMarkerState() }, event.origin);
      } catch (error) {
        event.source.postMessage({
          type: "frivplus:cloud-sync-status", gameId: GAME_ID, requestId: message.requestId,
          success: false, error: error instanceof Error ? error.message : "Não foi possível verificar os dados locais."
        }, event.origin);
      }
      return;
    }

    if (message.type === "frivplus:cloud-sync-resolved" && message.gameId === GAME_ID) {
      cloudSyncResolved = true;
      try {
        autoSaveState.lastFingerprint = localStorage.getItem(MERGE_PENDING_KEY) === "true" ? null : await getAutoSaveFingerprint();
      } catch (_) {}
      // If the player interacted while cloud reconciliation was running,
      // arm autosave now; otherwise wait for the first actual interaction.
      if (autoSaveState.interactionSeen) void armAutoSaveAfterUserInteraction();
      return;
    }

    if (message.type === "frivplus:save-complete" && message.gameId === GAME_ID) {
      const sameSnapshot = Number.isSafeInteger(message.mutationVersion) &&
        message.mutationVersion === mutationVersion;
      markCloudSaveSynced(message.savedAt, sameSnapshot);
      if (!sameSnapshot) {
        autoSaveState.lastFingerprint = null;
        localStorage.setItem(DIRTY_KEY, String(Date.now()));
        window.setTimeout(scanForAutomaticSave, 1600);
      }
      return;
    }

    if (message.type === "frivplus:save-request" && message.gameId === GAME_ID) {
      try {
        const exported = await exportSave();
        event.source.postMessage({
          type: "frivplus:save-response",
          gameId: GAME_ID,
          requestId: message.requestId,
          saveFile: exported.saveFile,
          slotName: exported.slotName,
          mutationVersion: exported.mutationVersion
        }, event.origin);
      } catch (error) {
        event.source.postMessage({
          type: "frivplus:save-response",
          gameId: GAME_ID,
          requestId: message.requestId,
          error: error instanceof Error ? error.message : "Falha ao exportar o progresso do Minecraft."
        }, event.origin);
      }
      return;
    }

    if (message.type === "frivplus:restore-request" && message.gameId === GAME_ID) {
      try {
        const incoming = message.saveBuffer instanceof ArrayBuffer ? message.saveBuffer : message.saveData;
        const restored = await importSave(incoming, {
          mergeOnly: message.mergeOnly === true,
          savedAt: typeof message.savedAt === "string" ? message.savedAt : null
        });
        event.source.postMessage({
          type: "frivplus:restore-response",
          gameId: GAME_ID,
          requestId: message.requestId,
          success: true,
          fileCount: restored && restored.recordCount,
          reloadRequired: true
        }, event.origin);
        setTimeout(() => window.location.reload(), 650);
      } catch (error) {
        event.source.postMessage({
          type: "frivplus:restore-response",
          gameId: GAME_ID,
          requestId: message.requestId,
          success: false,
          error: error instanceof Error ? error.message : "Falha ao restaurar o progresso do Minecraft."
        }, event.origin);
      }
    }
  });

  // Bridge versioned with the FrivPlus host. It exposes backup transfer only to
  // the FrivPlus production site and its Vercel preview deployments.
  const notifyTrustedParent = (payload, transfer = []) => {
    if (window.parent === window || !isTrustedParentOrigin(document.referrer ? new URL(document.referrer).origin : "")) return false;
    const parentOrigin = new URL(document.referrer).origin;
    window.parent.postMessage(payload, parentOrigin, transfer);
    return true;
  };

  window.addEventListener("message", async (event) => {
    if (event.source !== window.parent || !isTrustedParentOrigin(event.origin)) return;
    const message = event.data;
    if (!message || typeof message !== "object" || typeof message.type !== "string") return;

    if (message.type === "frivplus:mc1206:hello") {
      event.source.postMessage({ type: "frivplus:mc1206:ready", protocolVersion: 1 }, event.origin);
      return;
    }

    if (message.type === "frivplus:mc1206:backup:export") {
      try {
        const { blob, filename } = await createBackupFile();
        const buffer = await blob.arrayBuffer();
        event.source.postMessage({
          type: "frivplus:mc1206:backup:export-result",
          requestId: message.requestId || null,
          filename,
          mimeType: blob.type,
          buffer
        }, event.origin, [buffer]);
      } catch (error) {
        event.source.postMessage({ type: "frivplus:mc1206:backup:error", requestId: message.requestId || null, message: error.message }, event.origin);
      }
      return;
    }

    if (message.type === "frivplus:mc1206:backup:import" && message.buffer instanceof ArrayBuffer) {
      try {
        const confirmed = window.confirm("O site FrivPlus solicitou a restauração de um backup. Os dados atuais incluídos no arquivo serão substituídos. Deseja continuar?");
        if (!confirmed) {
          event.source.postMessage({ type: "frivplus:mc1206:backup:import-result", requestId: message.requestId || null, success: false, cancelled: true }, event.origin);
          return;
        }
        const file = new File([message.buffer], message.filename || "frivplus-minecraft.backup", { type: message.mimeType || "application/gzip" });
        const backup = await readBackupFile(file);
        await restoreBackup(backup);
        event.source.postMessage({ type: "frivplus:mc1206:backup:import-result", requestId: message.requestId || null, success: true }, event.origin);
      } catch (error) {
        event.source.postMessage({ type: "frivplus:mc1206:backup:error", requestId: message.requestId || null, message: error.message }, event.origin);
      }
    }
  });

  window.frivPlusSaveAdapter = Object.freeze({
    exportSave,
    importSave,
    startAutoSaveMonitor,
    stopAutoSaveMonitor
  });

  window.FrivPlusMinecraftSaveAPI = Object.freeze({
    protocolVersion: 2,
    exportBackup: createBackupObject,
    restoreBackup,
    exportSave,
    importSave,
    notifyParent: notifyTrustedParent
  });

  startAutoSaveMonitor();
  void refreshStorageStatus();
  setStatus("O Minecraft salva localmente e sincroniza checkpoints compatíveis com sua conta FrivPlus.");
  notifyTrustedParent({ type: "frivplus:mc1206:ready", protocolVersion: 2 });
})();
