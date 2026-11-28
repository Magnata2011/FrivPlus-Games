(() => {
  "use strict";

  const FORMAT = "frivplus-minecraft-backup";
  const FORMAT_VERSION = 1;
  const GAME_DATABASE_NAMES = new Set(["worlds", "resourcepacks", "resource_packs"]);
  const STORAGE_KEY_PATTERN = /(?:eaglercraft|minecraft)/i;
  const TRUSTED_PARENT_ORIGINS = new Set(["https://frivplus.vercel.app"]);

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
      .filter((database) => database.name && GAME_DATABASE_NAMES.has(database.name.toLowerCase()))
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
      if (key && STORAGE_KEY_PATTERN.test(key)) entries.push({ key, value: localStorage.getItem(key) });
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
    if (!snapshot || !GAME_DATABASE_NAMES.has(String(snapshot.name).toLowerCase()) || !Array.isArray(snapshot.stores)) {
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

  window.FrivPlusMinecraftSaveAPI = Object.freeze({
    protocolVersion: 1,
    exportBackup: createBackupObject,
    restoreBackup,
    notifyParent: notifyTrustedParent
  });

  void refreshStorageStatus();
  setStatus("O cliente salva mundos automaticamente neste navegador. Exporte um backup para proteger ou transferir seus dados.");
  notifyTrustedParent({ type: "frivplus:mc1206:ready", protocolVersion: 1 });
})();
