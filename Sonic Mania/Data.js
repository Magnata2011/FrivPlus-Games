// FrivPlus-patched Sonic Mania package loader.
// Retries transient CDN failures and reports a useful error instead of silently
// leaving Emscripten waiting on unresolved run dependencies.
var Module = typeof Module !== 'undefined' ? Module : {};
if (!Module.expectedDataFileDownloads) Module.expectedDataFileDownloads = 0;
Module.expectedDataFileDownloads++;

(() => {
  var isPthread = typeof ENVIRONMENT_IS_PTHREAD !== 'undefined' && ENVIRONMENT_IS_PTHREAD;
  var isWasmWorker = typeof ENVIRONMENT_IS_WASM_WORKER !== 'undefined' && ENVIRONMENT_IS_WASM_WORKER;
  if (isPthread || isWasmWorker) return;
  var isNode = globalThis.process && globalThis.process.versions &&
    globalThis.process.versions.node && globalThis.process.type !== 'renderer';

  async function loadPackage(metadata) {
    var PACKAGE_NAME = 'Data.data';
    var NUM_PARTS = 14;
    var BASE_URL = 'https://cdn.jsdelivr.net/gh/UGBONTOP/Sonic-Mania-InYourBrowser@main/';

    async function fetchPart(partIndex) {
      var partName = 'Data.data.part' + partIndex;
      var url = BASE_URL + partName;
      if (isNode) return new Uint8Array(require('fs').readFileSync(partName));

      var lastError;
      for (var attempt = 1; attempt <= 3; attempt++) {
        var controller = new AbortController();
        var timeout = setTimeout(() => controller.abort(), 60000);
        try {
          Module.setStatus && Module.setStatus(
            'Downloading part ' + (partIndex + 1) + '/' + NUM_PARTS +
            (attempt > 1 ? ' (tentativa ' + attempt + '/3)...' : '...')
          );
          var response = await fetch(url, { signal: controller.signal, cache: 'no-store' });
          if (!response.ok) throw new Error('HTTP ' + response.status + ' ao baixar ' + partName);
          if (!response.body) throw new Error('Resposta sem corpo para ' + partName);

          var chunks = [];
          var reader = response.body.getReader();
          while (true) {
            var result = await reader.read();
            if (result.done) break;
            if (result.value) chunks.push(result.value);
          }
          var totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
          if (!totalLength) throw new Error('Parte vazia: ' + partName);

          var output = new Uint8Array(totalLength);
          var offset = 0;
          for (var chunk of chunks) {
            output.set(chunk, offset);
            offset += chunk.length;
          }
          return output;
        } catch (error) {
          lastError = error;
          if (attempt < 3) {
            Module.setStatus && Module.setStatus(
              'Falha temporária na parte ' + (partIndex + 1) + '. Tentando novamente...'
            );
            await new Promise(resolve => setTimeout(resolve, 1200 * attempt));
          }
        } finally {
          clearTimeout(timeout);
        }
      }
      throw new Error('Não foi possível baixar ' + partName + ' após 3 tentativas: ' +
        (lastError && lastError.message ? lastError.message : String(lastError)));
    }

    async function fetchAndAssemble() {
      var promises = [];
      for (var i = 0; i < NUM_PARTS; i++) promises.push(fetchPart(i));
      var parts = await Promise.all(promises);
      var totalSize = parts.reduce((sum, part) => sum + part.length, 0);
      var assembled = new Uint8Array(totalSize);
      var offset = 0;
      for (var part of parts) {
        assembled.set(part, offset);
        offset += part.length;
      }
      Module.setStatus && Module.setStatus('Assembling Data.data...');
      return assembled.buffer;
    }

    async function runWithFS(Module) {
      var dependencies = metadata.files.map(file => 'fp ' + file.filename);
      dependencies.forEach(name => Module.addRunDependency(name));
      Module.addRunDependency('datafile_Data.data');
      if (!Module.preloadResults) Module.preloadResults = {};
      Module.preloadResults[PACKAGE_NAME] = { fromCache: false };

      try {
        var arrayBuffer = await fetchAndAssemble();
        if (!arrayBuffer || arrayBuffer.byteLength !== metadata.remote_package_size) {
          throw new Error('Tamanho inesperado de Data.data: ' +
            (arrayBuffer ? arrayBuffer.byteLength : 0) + ' bytes.');
        }
        var bytes = new Uint8Array(arrayBuffer);
        for (var file of metadata.files) {
          var fileData = bytes.subarray(file.start, file.end);
          Module.FS_createDataFile(file.filename, null, fileData, true, true, true);
          Module.removeRunDependency('fp ' + file.filename);
        }
        Module.removeRunDependency('datafile_Data.data');
      } catch (error) {
        var message = 'Falha ao carregar os dados do Sonic Mania: ' +
          (error && error.message ? error.message : String(error));
        console.error(message, error);
        Module.setStatus && Module.setStatus(message);
        Module.printErr && Module.printErr(message);
        var loadingText = document.getElementById('loading-text');
        if (loadingText) loadingText.textContent = message;
        var loadingScreen = document.getElementById('loading-screen');
        if (loadingScreen) {
          loadingScreen.style.backgroundImage = 'none';
          loadingScreen.style.backgroundColor = '#120b0b';
        }
        // Do not release dependencies: the game cannot start without /Data.rsdk.
        // Keep the explicit error visible instead of producing a misleading runtime crash.
      }
    }

    if (Module.calledRun) runWithFS(Module);
    else {
      if (!Module.preRun) Module.preRun = [];
      Module.preRun.push(runWithFS);
    }
  }

  loadPackage({
    files: [{ filename: '/Data.rsdk', start: 0, end: 208368695 }],
    remote_package_size: 208368695
  });
})();
