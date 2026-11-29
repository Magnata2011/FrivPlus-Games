"use strict";
const isGameDb=name=>typeof name==="string"&&/^[a-z0-9._-]{1,128}$/i.test(name)&&!/(?:frivplus|supabase)/i.test(name),FORMAT="frivplus-minecraft-backup",CF="frivplus-minecraft-cloud",CV=1,MAX=300000;
const TYPES={Int8Array,Uint8Array,Uint8ClampedArray,Int16Array,Uint16Array,Int32Array,Uint32Array,Float32Array,Float64Array,DataView,...(typeof BigInt64Array!=="undefined"?{BigInt64Array}:{}),...(typeof BigUint64Array!=="undefined"?{BigUint64Array}:{})};
const req=r=>new Promise((a,b)=>{r.onsuccess=()=>a(r.result);r.onerror=()=>b(r.error||Error("Falha no IndexedDB."));});
const done=t=>new Promise((a,b)=>{t.oncomplete=()=>a();t.onerror=()=>b(t.error||Error("Transação IndexedDB falhou."));t.onabort=()=>b(t.error||Error("Transação IndexedDB cancelada."));});
function to64(u){let s="";for(let i=0;i<u.length;i+=32768)s+=String.fromCharCode(...u.subarray(i,Math.min(i+32768,u.length)));return btoa(s);}
function from64(s){let x;try{x=atob(s);}catch{throw Error("Base64 inválido no salvamento.");}const u=new Uint8Array(x.length);for(let i=0;i<x.length;i++)u[i]=x.charCodeAt(i);return u;}
async function enc(v,seen=new WeakSet()){
 if(v===undefined)return {__fpType:"Undefined"};if(typeof v==="bigint")return {__fpType:"BigInt",value:v.toString()};if(v===null||typeof v!=="object")return v;if(seen.has(v))throw Error("Referência circular no IndexedDB.");
 if(v instanceof Date)return {__fpType:"Date",value:v.toISOString()};if(v instanceof ArrayBuffer)return {__fpType:"ArrayBuffer",data:to64(new Uint8Array(v))};if(ArrayBuffer.isView(v))return {__fpType:"TypedArray",name:v.constructor.name,data:to64(new Uint8Array(v.buffer,v.byteOffset,v.byteLength))};if(v instanceof Blob)return {__fpType:"Blob",mime:v.type,data:to64(new Uint8Array(await v.arrayBuffer()))};if(v instanceof RegExp)return {__fpType:"RegExp",source:v.source,flags:v.flags};
 seen.add(v);try{if(Array.isArray(v)){const a=[];for(const x of v)a.push(await enc(x,seen));return a;}if(v instanceof Map){const a=[];for(const [k,x] of v)a.push([await enc(k,seen),await enc(x,seen)]);return {__fpType:"Map",entries:a};}if(v instanceof Set){const a=[];for(const x of v)a.push(await enc(x,seen));return {__fpType:"Set",entries:a};}const o={};for(const [k,x] of Object.entries(v))Object.defineProperty(o,k,{value:await enc(x,seen),enumerable:true,writable:true,configurable:true});return o;}finally{seen.delete(v);}
}
async function dec(v){
 if(Array.isArray(v)){const a=[];for(const x of v)a.push(await dec(x));return a;}if(!v||typeof v!=="object")return v;
 switch(v.__fpType){case "Undefined":return undefined;case "BigInt":return BigInt(v.value);case "Date":return new Date(v.value);case "ArrayBuffer":{const x=from64(v.data);return x.buffer.slice(x.byteOffset,x.byteOffset+x.byteLength);}case "TypedArray":{const C=TYPES[v.name];if(!C)throw Error("Tipo binário não suportado: "+v.name);const x=from64(v.data),b=x.buffer.slice(x.byteOffset,x.byteOffset+x.byteLength);return v.name==="DataView"?new DataView(b):new C(b);}case "Blob":return new Blob([from64(v.data)],{type:v.mime||"application/octet-stream"});case "RegExp":return new RegExp(v.source,v.flags);case "Map":{const m=new Map();for(const [k,x] of v.entries)m.set(await dec(k),await dec(x));return m;}case "Set":{const s=new Set();for(const x of v.entries)s.add(await dec(x));return s;}default:{const o={};for(const [k,x] of Object.entries(v))Object.defineProperty(o,k,{value:await dec(x),enumerable:true,writable:true,configurable:true});return o;}}
}
async function databases(){if(!indexedDB.databases)throw Error("Navegador sem suporte à listagem de bancos IndexedDB.");return (await indexedDB.databases()).filter(x=>isGameDb(x.name)).map(x=>({name:x.name,version:x.version||1}));}
const open=name=>req(indexedDB.open(name));
async function inspect(profile){let count=0,n=0;for(const d of await databases()){const db=await open(d.name);try{const names=[...db.objectStoreNames];if(!names.length)continue;n++;const t=db.transaction(names,"readonly"),wait=done(t),c=await Promise.all(names.map(x=>req(t.objectStore(x).count())));await wait;count+=c.reduce((a,b)=>a+Number(b||0),0);}finally{db.close();}}return {hasLocalData:count>0||(profile||[]).length>0,databaseCount:n,recordCount:count,profileCount:(profile||[]).length};}
async function exportDb(d){const db=await open(d.name);try{const names=[...db.objectStoreNames];if(!names.length)return null;const t=db.transaction(names,"readonly"),wait=done(t),raw=await Promise.all(names.map(async name=>{const s=t.objectStore(name),keys=await req(s.getAllKeys()),values=await req(s.getAll()),indexes=[...s.indexNames].map(n=>{const i=s.index(n);return {name:i.name,keyPath:i.keyPath,unique:i.unique,multiEntry:i.multiEntry};});return {name,keyPath:s.keyPath,autoIncrement:s.autoIncrement,indexes,keys,values};}));await wait;let count=0;const stores=[];for(const s of raw){if(s.keys.length!==s.values.length)throw Error("Falha ao ler "+d.name+"/"+s.name);count+=s.keys.length;if(count>MAX)throw Error("Banco contém registros demais.");const records=[];for(let i=0;i<s.keys.length;i++)records.push({key:await enc(s.keys[i]),value:await enc(s.values[i])});stores.push({name:s.name,keyPath:s.keyPath,autoIncrement:s.autoIncrement,indexes:s.indexes,records});}return {name:d.name,version:d.version,stores};}finally{db.close();}}
async function* backupJsonChunks(profile){
 const metadata={format:FORMAT,formatVersion:1,game:"EaglercraftX 1.20.6 WASM-GC",createdAt:new Date().toISOString(),profileStorage:profile||[]};
 yield '{"format":'+JSON.stringify(metadata.format)+',"formatVersion":1,"game":'+JSON.stringify(metadata.game)+',"createdAt":'+JSON.stringify(metadata.createdAt)+',"profileStorage":'+JSON.stringify(metadata.profileStorage)+',"databases":[';
 let firstDb=true;
 for(const d of await databases()){
  const db=await open(d.name);
  try{
   const names=[...db.objectStoreNames];if(!names.length)continue;
   if(!firstDb)yield ',';firstDb=false;
   yield '{"name":'+JSON.stringify(d.name)+',"version":'+JSON.stringify(d.version)+',"stores":[';
   let firstStore=true;
   for(const name of names){
    const t=db.transaction([name],"readonly"),wait=done(t),s=t.objectStore(name);
    const keys=await req(s.getAllKeys()),values=await req(s.getAll());await wait;
    if(keys.length!==values.length)throw Error("Falha ao ler "+d.name+"/"+name);
    const indexes=[...s.indexNames].map(n=>{const i=s.index(n);return {name:i.name,keyPath:i.keyPath,unique:i.unique,multiEntry:i.multiEntry};});
    if(!firstStore)yield ',';firstStore=false;
    yield '{"name":'+JSON.stringify(name)+',"keyPath":'+JSON.stringify(s.keyPath)+',"autoIncrement":'+JSON.stringify(s.autoIncrement)+',"indexes":'+JSON.stringify(indexes)+',"records":[';
    for(let i=0;i<keys.length;i++){
     if(i)yield ',';
     const record={key:await enc(keys[i]),value:await enc(values[i])};
     yield JSON.stringify(record);
    }
    yield ']}';
   }
   yield ']}';
  }finally{db.close();}
 }
 yield ']}';
}
async function exportSave(profile){
 const stream=new ReadableStream({
  start(controller){
   const iterator=(async function*(){yield* backupJsonChunks(profile);})();
   const pump=async()=>{try{while(true){const next=await iterator.next();if(next.done){controller.close();return;}controller.enqueue(new TextEncoder().encode(next.value));}}catch(error){controller.error(error);}};
   void pump();
  }
 });
 if(!self.CompressionStream)throw Error("Este navegador não oferece compactação gzip necessária para sincronizar mundos grandes.");
 const compressed=stream.pipeThrough(new CompressionStream("gzip"));
 const saveFile=await new Response(compressed).blob();
 if(saveFile.size>100*1024*1024)throw Error("O salvamento do Minecraft ultrapassa o limite atual de 100 MB da nuvem.");
 return new Blob([saveFile],{type:"application/gzip"});
}
const norm=x=>Array.isArray(x)?JSON.stringify(x):x;
function schema(db){const t=db.transaction([...db.objectStoreNames],"readonly");return [...db.objectStoreNames].map(n=>{const s=t.objectStore(n);return {name:s.name,keyPath:s.keyPath,autoIncrement:s.autoIncrement,indexes:[...s.indexNames].map(k=>{const i=s.index(k);return {name:i.name,keyPath:i.keyPath,unique:i.unique,multiEntry:i.multiEntry};}).sort((a,b)=>a.name.localeCompare(b.name))};});}
function matches(a,b){if(a.length!==b.length)return false;const m=new Map(a.map(x=>[x.name,x]));return b.every(s=>{const e=m.get(s.name);return e&&norm(e.keyPath)===norm(s.keyPath)&&e.autoIncrement===s.autoIncrement&&JSON.stringify([...e.indexes].sort((x,y)=>x.name.localeCompare(y.name)))===JSON.stringify([...(s.indexes||[])].sort((x,y)=>x.name.localeCompare(y.name)));});}
async function openRestore(s){const old=(await indexedDB.databases()).find(x=>x.name===s.name);let v=null;if(old){const db=await open(s.name),empty=!db.objectStoreNames.length,ver=db.version||1;db.close();if(empty)v=Math.max(ver+1,Number(s.version)||1);}else v=Math.max(1,Number(s.version)||1);return new Promise((a,b)=>{const r=v?indexedDB.open(s.name,v):indexedDB.open(s.name);r.onupgradeneeded=()=>{const db=r.result;for(const x of s.stores){if(db.objectStoreNames.contains(x.name))continue;const st=db.createObjectStore(x.name,{keyPath:x.keyPath===null?null:x.keyPath,autoIncrement:Boolean(x.autoIncrement)});for(const i of x.indexes||[])st.createIndex(i.name,i.keyPath,{unique:Boolean(i.unique),multiEntry:Boolean(i.multiEntry)});}};r.onsuccess=()=>a(r.result);r.onerror=()=>b(r.error||Error("Não foi possível abrir "+s.name));r.onblocked=()=>b(Error("Feche outras abas do Minecraft e tente novamente."));});}
async function restoreDb(s,merge){if(!s||!isGameDb(s.name)||!Array.isArray(s.stores)||s.stores.length>32)throw Error("Banco não permitido no salvamento.");const db=await openRestore(s);try{if(!s.stores.length)return 0;if(!matches(schema(db),s.stores))throw Error("A estrutura do banco "+s.name+" é diferente. Os dados desse banco foram preservados.");let n=0;const ss=[];for(const x of s.stores){if(!Array.isArray(x.records))throw Error("Registros inválidos.");n+=x.records.length;if(n>MAX)throw Error("Backup contém registros demais.");const records=[];for(const r of x.records)records.push({key:await dec(r.key),value:await dec(r.value)});ss.push({...x,records});}const t=db.transaction(ss.map(x=>x.name),"readwrite"),wait=done(t);for(const x of ss){const st=t.objectStore(x.name);if(!merge)st.clear();for(const r of x.records){if(!merge){if(st.keyPath===null)st.put(r.value,r.key);else st.put(r.value);}else{const q=st.getKey(r.key);q.onsuccess=()=>{if(q.result===undefined){if(st.keyPath===null)st.put(r.value,r.key);else st.put(r.value);}};}}}await wait;return n;}finally{db.close();}}
async function restoreSave(input,merge){
 let backup;
 if(input instanceof ArrayBuffer){
  const bytes=new Uint8Array(input);
  if(bytes.length>=2&&bytes[0]===0x1f&&bytes[1]===0x8b){
   if(!self.DecompressionStream)throw Error("Este navegador não consegue descompactar o salvamento.");
   const raw=await new Response(new Blob([input]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
   backup=JSON.parse(new TextDecoder().decode(raw));
  }else{
   const parsed=JSON.parse(new TextDecoder().decode(input));
   if(parsed&&parsed.gameId==="minecraft"&&parsed.format===CF&&typeof parsed.data==="string"){
    const legacy=from64(parsed.data);
    const raw=parsed.encoding==="gzip-base64"
     ? await new Response(new Blob([legacy]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer()
     : legacy.buffer.slice(legacy.byteOffset,legacy.byteOffset+legacy.byteLength);
    backup=JSON.parse(new TextDecoder().decode(raw));
   }else backup=parsed;
  }
 }else if(input&&typeof input==="object"&&input.gameId==="minecraft"&&input.format===CF&&typeof input.data==="string"){
  const legacy=from64(input.data);
  const raw=input.encoding==="gzip-base64"
   ? await new Response(new Blob([legacy]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer()
   : legacy.buffer.slice(legacy.byteOffset,legacy.byteOffset+legacy.byteLength);
  backup=JSON.parse(new TextDecoder().decode(raw));
 }else backup=input;
 if(!backup||backup.format!==FORMAT||backup.formatVersion!==1||!Array.isArray(backup.databases)||backup.databases.length>16||!Array.isArray(backup.profileStorage))throw Error("Conteúdo do salvamento inválido.");
 let n=0;for(const d of backup.databases)n+=await restoreDb(d,merge);return {profileStorage:backup.profileStorage,recordCount:n,createdAt:backup.createdAt||null};
}
self.addEventListener("message",e=>{const m=e.data;if(!m||typeof m.id!=="string")return;Promise.resolve().then(async()=>{if(m.action==="inspect")return inspect(m.profileStorage||[]);if(m.action==="export")return {saveFile:await exportSave(m.profileStorage||[])};if(m.action==="restore")return restoreSave(m.buffer instanceof ArrayBuffer?m.buffer:m.saveData,Boolean(m.mergeOnly));throw Error("Ação desconhecida no worker.");}).then(result=>self.postMessage({id:m.id,success:true,result})).catch(error=>self.postMessage({id:m.id,success:false,error:error instanceof Error?error.message:"Falha no salvamento Minecraft."}));});
