// LoreCodex Tavern Helper card loader. Keep this URL stable in cards.
(async () => {
  const host = window.parent;
  if (!host || host === window) throw new Error('LoreCodex loader must run inside Tavern Helper');
  if (host.__lcHelper || host.loreCodexGenerateInterceptor) {
    host.toastr?.warning?.('请先停用其他 LoreCodex 实例并刷新酒馆');
    return;
  }
  const life = host.__lcHelper = new host.AbortController();
  let script = null;
  let blobUrl = '';
  function stop() {
    life.abort();
    if (host.__lcHelper === life) delete host.__lcHelper;
    if (blobUrl) { host.URL.revokeObjectURL(blobUrl); blobUrl = ''; }
    script?.remove();
    script = null;
  }
  window.addEventListener('pagehide', stop, { once: true });
  try {
    const source = await fetch("https://github.com/lena13144/lorecodex/releases/download/v4.4.0/lorecodex-tavern-helper-v4.4.0.js", { cache: 'no-store', signal: life.signal }).then(r => {
      if (!r.ok) throw new Error('LoreCodex 下载失败：HTTP ' + r.status);
      return r.text();
    });
    if (life.signal.aborted) return;
    script = host.document.createElement('script');
    script.type = 'module';
    blobUrl = host.URL.createObjectURL(new host.Blob([source], { type: 'text/javascript' }));
    script.src = blobUrl;
    script.onerror = () => { stop(); host.toastr?.error?.('LoreCodex 加载失败，请查看控制台'); };
    host.document.head.append(script);
  } catch (err) {
    stop();
    if (err?.name !== 'AbortError') {
      host.toastr?.error?.('LoreCodex 远程加载失败，请检查网络或跨域限制');
      throw err;
    }
  }
})();
