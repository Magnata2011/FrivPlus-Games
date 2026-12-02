/* FrivPlus / Vynex download-aware game loader. */
(() => {
  if (window.__vynexDownloadLoader) return;
  window.__vynexDownloadLoader = true;

  const state = {
    downloaded: 0, active: 0, unityProgress: null, speed: 0,
    lastBytes: 0, lastTime: performance.now(),
    config: {
      title: document.title || "Jogo", style: "orbit",
      accentRgb: "#438bff", backgroundRgb: "#080d13", infoRgb: "#b8c7da",
      showTitle: true, showDownloadInfo: true,
      showDownloadPercentage: true, showDownloadSpeed: false
    }
  };

  let overlay, titleNode, infoNode, percentNode, speedNode, fillNode, trackNode;
  let hideTimer = 0;
  let pageLoaded = document.readyState === "complete";
  const seenResources = new Set();
  const clamp = (v,a,b) => Math.min(b,Math.max(a,v));
  const formatMB = n => (n/1048576).toLocaleString("pt-BR",{minimumFractionDigits:1,maximumFractionDigits:1});
  const safeColor = (v,fallback) => typeof v==="string" && /^#[0-9a-f]{6}$/i.test(v) ? v : fallback;

  function buildOverlay() {
    if (overlay) return;
    const style = document.createElement("style");
    style.textContent =
      "#vynex-download-loader{position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:24px;background:var(--vynex-bg,#080d13);color:var(--vynex-info,#b8c7da);font:500 14px/1.45 Inter,system-ui,sans-serif;opacity:1;visibility:visible;transition:opacity .32s ease,visibility .32s ease}" +
      "#vynex-download-loader.vynex-hidden{opacity:0;visibility:hidden;pointer-events:none}" +
      "#vynex-download-loader .vynex-card{width:min(440px,100%);display:grid;justify-items:center;gap:16px;text-align:center}" +
      "#vynex-download-loader .vynex-brand{font:700 11px/1.2 Inter,system-ui,sans-serif;letter-spacing:.22em;text-transform:uppercase;color:var(--vynex-accent)}" +
      "#vynex-download-loader .vynex-title{max-width:100%;overflow-wrap:anywhere;font:650 clamp(18px,3vw,24px)/1.2 Inter,system-ui,sans-serif;color:#fff}" +
      "#vynex-download-loader .vynex-subtitle{font-size:12px;letter-spacing:.08em;text-transform:uppercase;opacity:.72}" +
      "#vynex-download-loader .vynex-track{width:min(330px,100%);height:5px;overflow:hidden;border-radius:99px;background:color-mix(in srgb,var(--vynex-info) 15%,transparent)}" +
      "#vynex-download-loader .vynex-fill{width:0;height:100%;border-radius:inherit;background:var(--vynex-accent);box-shadow:0 0 18px color-mix(in srgb,var(--vynex-accent) 65%,transparent);transition:width .18s ease}" +
      "#vynex-download-loader .vynex-stats{width:min(330px,100%);display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;font:500 12px/1.3 ui-monospace,monospace;color:var(--vynex-info)}" +
      "#vynex-download-loader .vynex-animation{position:relative;width:42px;height:42px;display:grid;place-items:center;color:var(--vynex-accent)}" +
      "#vynex-download-loader .vynex-animation i{display:block;position:absolute}" +
      "#vynex-download-loader[data-style=orbit] .vynex-animation{border:2px solid color-mix(in srgb,var(--vynex-accent) 22%,transparent);border-top-color:var(--vynex-accent);border-radius:50%;animation:vynex-spin .9s linear infinite}" +
      "#vynex-download-loader[data-style=orbit] .vynex-animation i:first-child{width:7px;height:7px;border-radius:50%;background:var(--vynex-accent);top:2px;left:17px}" +
      "#vynex-download-loader[data-style=pulse] .vynex-animation{border-radius:50%;background:color-mix(in srgb,var(--vynex-accent) 12%,transparent);animation:vynex-pulse 1.2s ease-in-out infinite}" +
      "#vynex-download-loader[data-style=pulse] .vynex-animation i:first-child{width:12px;height:12px;border-radius:50%;background:var(--vynex-accent)}" +
      "#vynex-download-loader[data-style=bars] .vynex-animation{display:flex;align-items:center;justify-content:center;gap:4px}" +
      "#vynex-download-loader[data-style=bars] .vynex-animation i{position:static;width:5px;height:16px;border-radius:5px;background:var(--vynex-accent);animation:vynex-bars .8s ease-in-out infinite}" +
      "#vynex-download-loader[data-style=bars] .vynex-animation i:nth-child(2){animation-delay:.12s}#vynex-download-loader[data-style=bars] .vynex-animation i:nth-child(3){animation-delay:.24s}" +
      "#vynex-download-loader[data-style=scan] .vynex-animation{width:46px;height:30px;overflow:hidden;border-block:1px solid var(--vynex-accent)}" +
      "#vynex-download-loader[data-style=scan] .vynex-animation:before{content:'';position:absolute;inset:0;background:linear-gradient(90deg,transparent,var(--vynex-accent),transparent);opacity:.25;animation:vynex-scan 1.1s ease-in-out infinite}" +
      "#vynex-download-loader[data-style=scan] .vynex-animation i:first-child{width:2px;height:100%;left:0;background:var(--vynex-accent);animation:vynex-scan-line 1.1s ease-in-out infinite}" +
      "#vynex-download-loader .vynex-indeterminate .vynex-fill{width:35%!important;animation:vynex-indeterminate 1.35s ease-in-out infinite}" +
      "@keyframes vynex-spin{to{transform:rotate(360deg)}}@keyframes vynex-pulse{50%{transform:scale(1.18);opacity:.65}}" +
      "@keyframes vynex-bars{0%,100%{height:9px;opacity:.55}50%{height:29px;opacity:1}}" +
      "@keyframes vynex-scan{0%,100%{transform:translateX(-55%)}50%{transform:translateX(55%)}}" +
      "@keyframes vynex-scan-line{0%,100%{transform:translateX(0)}50%{transform:translateX(44px)}}" +
      "@keyframes vynex-indeterminate{0%{transform:translateX(-110%)}100%{transform:translateX(400%)}}" +
      "@media(prefers-reduced-motion:reduce){#vynex-download-loader *{animation-duration:3s!important;transition-duration:.01ms!important}}";
    (document.head||document.documentElement).appendChild(style);

    overlay=document.createElement("div");
    overlay.id="vynex-download-loader";
    overlay.dataset.style="orbit";
    overlay.innerHTML='<div class="vynex-card" role="status" aria-live="polite">' +
      '<div class="vynex-animation" aria-hidden="true"><i></i><i></i><i></i></div>' +
      '<div class="vynex-brand">VYNEX · CARREGANDO</div>' +
      '<strong class="vynex-title"></strong><span class="vynex-subtitle">Carregando arquivos...</span>' +
      '<div class="vynex-track vynex-indeterminate"><div class="vynex-fill"></div></div>' +
      '<div class="vynex-stats"><span class="vynex-info"></span><span class="vynex-percent"></span><span class="vynex-speed"></span></div></div>';
    document.documentElement.appendChild(overlay);
    titleNode=overlay.querySelector(".vynex-title");
    infoNode=overlay.querySelector(".vynex-info");
    percentNode=overlay.querySelector(".vynex-percent");
    speedNode=overlay.querySelector(".vynex-speed");
    fillNode=overlay.querySelector(".vynex-fill");
    trackNode=overlay.querySelector(".vynex-track");
    applyConfig(state.config);
    render();
  }

  function applyConfig(next) {
    if(!next||typeof next!=="object") return;
    state.config={
      ...state.config,...next,
      accentRgb:safeColor(next.accentRgb,state.config.accentRgb),
      backgroundRgb:safeColor(next.backgroundRgb,state.config.backgroundRgb),
      infoRgb:safeColor(next.infoRgb,state.config.infoRgb)
    };
    if(!overlay) return;
    overlay.dataset.style=["orbit","pulse","bars","scan"].includes(state.config.style)?state.config.style:"orbit";
    overlay.style.setProperty("--vynex-accent",state.config.accentRgb);
    overlay.style.setProperty("--vynex-bg",state.config.backgroundRgb);
    overlay.style.setProperty("--vynex-info",state.config.infoRgb);
    titleNode.textContent=state.config.title||document.title||"Jogo";
    titleNode.hidden=state.config.showTitle===false;
    infoNode.hidden=state.config.showDownloadInfo===false;
    percentNode.hidden=state.config.showDownloadPercentage===false;
    speedNode.hidden=state.config.showDownloadSpeed!==true;
    render();
  }

  function render() {
    if(!overlay||!fillNode) return;
    infoNode.textContent=state.config.showDownloadInfo===false?"":formatMB(state.downloaded)+" MB baixados";
    percentNode.textContent=state.config.showDownloadPercentage===false||!Number.isFinite(state.unityProgress)?"":Math.round(clamp(state.unityProgress,0,1)*100)+"%";
    speedNode.textContent=state.config.showDownloadSpeed===true?(state.speed/1048576).toLocaleString("pt-BR",{maximumFractionDigits:1})+" MB/s":"";
    if(!Number.isFinite(state.unityProgress)){
      trackNode.classList.add("vynex-indeterminate");
      fillNode.style.width="35%";
    }else{
      trackNode.classList.remove("vynex-indeterminate");
      fillNode.style.width=(Math.round(clamp(state.unityProgress,0,1)*1000)/10)+"%";
    }
  }

  function countBytes(bytes) {
    if(!Number.isFinite(bytes)||bytes<=0) return;
    state.downloaded+=bytes;
    render();
  }

  function hideLoader() {
    if(!overlay) return;
    overlay.classList.add("vynex-hidden");
    window.setTimeout(()=>{if(overlay)overlay.remove();},420);
  }

  function cancelHideCheck() {
    if(hideTimer) {
      window.clearTimeout(hideTimer);
      hideTimer=0;
    }
  }

  function scheduleHideCheck() {
    if(!pageLoaded||state.active>0||Number.isFinite(state.unityProgress)||hideTimer) return;
    // Do not restart this timer on every progress tick: otherwise non-Unity
    // games keep the overlay forever even after every request has finished.
    hideTimer=window.setTimeout(()=>{
      hideTimer=0;
      if(pageLoaded&&state.active===0&&!Number.isFinite(state.unityProgress)) hideLoader();
    },1000);
  }

  function wrapUnity(fn) {
    if(typeof fn!=="function"||fn.__vynexWrapped) return fn;
    const wrapped=function(...args){
      const originalProgress=args[2];
      args[2]=(progress)=>{
        if(Number.isFinite(progress)){state.unityProgress=clamp(progress,0,1);render();}
        if(typeof originalProgress==="function")originalProgress(progress);
      };
      const result=fn.apply(this,args);
      if(result&&typeof result.then==="function"){
        result.then(()=>{
          state.unityProgress=1;render();window.setTimeout(hideLoader,220);
        },()=>{state.unityProgress=null;render();});
      }
      return result;
    };
    Object.defineProperty(wrapped,"__vynexWrapped",{value:true});
    return wrapped;
  }

  function hookUnity() {
    try{
      const descriptor=Object.getOwnPropertyDescriptor(window,"createUnityInstance");
      if(descriptor&&descriptor.get&&descriptor.set)return;
      let current=typeof window.createUnityInstance==="function"?wrapUnity(window.createUnityInstance):undefined;
      Object.defineProperty(window,"createUnityInstance",{
        configurable:true,enumerable:true,
        get(){return current;},set(value){current=wrapUnity(value);}
      });
    }catch{
      const current=window.createUnityInstance;
      if(typeof current==="function"&&!current.__vynexWrapped)window.createUnityInstance=wrapUnity(current);
    }
  }

  const xhrState=new WeakMap();
  const nativeXhrSend=XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send=function(...args){
    cancelHideCheck();
    state.active+=1;
    xhrState.set(this,{last:0});
    this.addEventListener("progress",(event)=>{
      const item=xhrState.get(this);
      if(!item)return;
      const loaded=Number(event.loaded)||0;
      countBytes(Math.max(0,loaded-item.last));
      item.last=loaded;
    });
    this.addEventListener("loadend",()=>{
      state.active=Math.max(0,state.active-1);
      scheduleHideCheck();
    },{once:true});
    try{return nativeXhrSend.apply(this,args);}
    catch(error){state.active=Math.max(0,state.active-1);scheduleHideCheck();throw error;}
  };

  const nativeFetch=window.fetch.bind(window);
  window.fetch=async function(...args){
    cancelHideCheck();
    state.active+=1;
    let finished=false;
    const finish=()=>{
      if(finished)return;
      finished=true;
      state.active=Math.max(0,state.active-1);
      scheduleHideCheck();
    };
    try{
      const response=await nativeFetch(...args);
      try{
        const copy=response.clone();
        if(!copy.body){finish();return response;}
        const reader=copy.body.getReader();
        (async()=>{
          try{
            while(true){
              const {done,value}=await reader.read();
              if(done)break;
              if(value)countBytes(value.byteLength);
            }
          }catch{}
          finally{finish();}
        })();
      }catch{finish();}
      return response;
    }catch(error){
      finish();
      throw error;
    }
  };

  if("PerformanceObserver" in window){
    try{
      const resourceObserver=new PerformanceObserver((list)=>{
        for(const entry of list.getEntries()){
          const resource=entry;
          if(resource.initiatorType==="xmlhttprequest"||resource.initiatorType==="fetch")continue;
          const key=resource.name+"|"+resource.startTime+"|"+resource.duration;
          if(seenResources.has(key))continue;
          seenResources.add(key);
          if(Number.isFinite(resource.transferSize)&&resource.transferSize>0)countBytes(resource.transferSize);
        }
      });
      resourceObserver.observe({type:"resource",buffered:true});
    }catch{}
  }

  window.addEventListener("message",(event)=>{
    if(event.source===window.parent&&event.data&&event.data.type==="vynex-loader-config")applyConfig(event.data.config);
  });

  hookUnity();
  const observer=new MutationObserver((mutations)=>{
    for(const mutation of mutations)for(const node of mutation.addedNodes){
      if(node.nodeType===1&&node.tagName==="SCRIPT")node.addEventListener("load",hookUnity,{once:true});
    }
    hookUnity();
  });
  observer.observe(document.documentElement,{childList:true,subtree:true});

  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",buildOverlay,{once:true});
  else buildOverlay();
  window.addEventListener("load",()=>{pageLoaded=true;scheduleHideCheck();},{once:true});

  window.setInterval(()=>{
    const now=performance.now();
    const elapsed=Math.max(1,now-state.lastTime)/1000;
    state.speed=(state.downloaded-state.lastBytes)/elapsed;
    state.lastBytes=state.downloaded;
    state.lastTime=now;
    render();
    scheduleHideCheck();
  },300);

  if(window.parent!==window)window.parent.postMessage({type:"vynex-loader-ready"},"*");
})();