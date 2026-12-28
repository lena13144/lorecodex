import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';

const { build } = createRequire(import.meta.url)('esbuild');
const root = fileURLToPath(new URL('../extension/st-tree-lore/', import.meta.url));
const read = name => readFileSync(path.resolve(root, name), 'utf8');
const version = JSON.parse(read('../../manifest.json')).version;
const releaseJsName = `lorecodex-tavern-helper-v${version}.js`;
const releaseJsUrl = `https://github.com/lena13144/lorecodex/releases/download/v${version}/${releaseJsName}`;
const demo = JSON.stringify('data:application/json;charset=utf-8,' + encodeURIComponent(read('ui/demo-chronicles.lorepack.json')));

function replace(source, pattern, value) {
    assert.match(source, pattern);
    return source.replace(pattern, () => value);
}

async function bundle(entry, contents) {
    const result = await build({
        stdin: { contents, resolveDir: root, sourcefile: entry },
        bundle: true, write: false, minify: true, format: 'esm', target: 'es2022',
        plugins: [{ name: 'embedded-workbench', setup(builder) {
            builder.onLoad({ filter: /[\\/]ui[\\/]js[\\/].*\.js$/ }, ({ path: file }) => {
                let js = read(file).replaceAll('window.location.search', 'window.location.hash.slice(1)');
                if (file.endsWith('api.js')) {
                    js = replace(js, /import\(new URL\('[^']*browser_engine.js'.*\r?\n\s*\.catch\(.*\)/, "import('../../browser_engine.js')");
                    js = replace(js, /new URL\('[^']*demo-chronicles.*?\.href/, demo);
                }
                return { contents: js };
            });
        }}],
    });
    return result.outputFiles[0].text;
}

const ui = await bundle('workbench.js', "import './ui/js/main.js'");
let html = replace(read('ui/index.html'), /<link [^>]*styles.css[^>]*>/, '<style>' + read('ui/styles.css') + '</style>');
html = replace(html, /<script type="module" src="\.\/js\/main.js"><\/script>/,
    '<script type="module">' + ui.replace(/<\/script/gi, '<\\/script') + '</script>');

let js = replace(read('index.js'), /const stRootUrl = new URL\([\s\S]*?\n\);/, 'const stRootUrl = new URL("/", location.href);');
js = replace(js, /import\(new URL\('browser_engine.js'.*?\.href\)/, "import('./browser_engine.js')");
js = replace(js, /new URL\('\.\/ui\/demo-chronicles.*?\.href/, demo);
js = replace(js, /const localUiUrl =[\s\S]*?isLocalUi: true,/, `return {
            embedUrl: workbenchUrl + '#' + qEmbed + hash.replace('#', '&'),
            standaloneUrl: workbenchUrl + '#' + qStandalone + hash.replace('#', '&'),
            isLocalUi: true,`);
js = replace(js, /const \{\s*extension_prompt_types,/, `
const lifetime = window.__lcHelper;
if (!lifetime || lifetime.signal.aborted || window.loreCodexGenerateInterceptor) throw Error('LoreCodex 已加载或脚本已停用');
const workbenchUrl = URL.createObjectURL(new Blob([${JSON.stringify(html)}.replace("<head>", () => '<head><base href="' + stRootUrl.href + '">')], {type:'text/html;charset=utf-8'}));
const style = document.createElement('style');
style.textContent = ${JSON.stringify(read('style.css'))};
document.head.append(style);
const { extension_prompt_types,`);
js = js.replaceAll('eventSource?.on?.(', 'listen(').replaceAll('eventSource.on(', 'listen(');
js = replace(js, /const initialOk = await fetchCorporaAndHealth\(cfg\);/, 'const initialOk = await fetchCorporaAndHealth(cfg);\n    if (lifetime.signal.aborted) return;');
js = replace(js, /window\.addEventListener\('message',/, 'if (lifetime.signal.aborted) return;\n    window.addEventListener("message",');
js = replace(js, /\}\);\s*\}\);\s*$/, '}, {signal:lifetime.signal});\n});');
js = js.replaceAll('SlashCommandParser.addCommandObject(', 'registerCommand(');
const code = await bundle('helper.js', js + '\n' + read('../../scripts/tavern_helper_runtime.js'));
assert(!code.includes('import.meta.url'));
const jsOut = path.resolve(root, `../../dist/${releaseJsName}`);
mkdirSync(path.dirname(jsOut), { recursive: true });
writeFileSync(jsOut, code);
const loader = `// LoreCodex Tavern Helper card loader. Keep this URL stable in cards.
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
    const source = await fetch(${JSON.stringify(releaseJsUrl)}, { cache: 'no-store', signal: life.signal }).then(r => {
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
`;
writeFileSync(path.resolve(root, '../../examples/lorecodex-tavern-helper-loader.js'), loader);
const content = `(() => {
    const host = window.parent;
    if (host.__lcHelper || host.loreCodexGenerateInterceptor) {
        host.toastr.warning('请先停用其他 LoreCodex 实例并刷新酒馆');
        return;
    }
    const life = host.__lcHelper = new host.AbortController();
    const script = host.document.createElement('script');
    script.type = 'module';
    script.src = host.URL.createObjectURL(new host.Blob([${JSON.stringify(code)}], {type:'text/javascript'}));
    function stop() {
        life.abort();
        if (host.__lcHelper === life) delete host.__lcHelper;
        host.URL.revokeObjectURL(script.src);
        script.remove();
    }
    script.onerror = () => { stop(); host.toastr.error('LoreCodex 加载失败，请查看控制台'); };
    window.addEventListener('pagehide', stop, {once:true});
    host.document.head.append(script);
})();`;
const data = { type:'script', id:'f192193f-03ed-4d30-b396-fc078e61c723', name:'LoreCodex v' + version,
    enabled:false, content, info:'导入全局脚本库后启用，在扩展设置中打开 LoreCodex。请勿同时启用原版扩展。更新后刷新页面。',
    button:{ enabled:false, buttons:[] }, data:{} };
const out = path.resolve(root, '../../dist/LoreCodex-v' + version + '-酒馆助手.json');
mkdirSync(path.dirname(out), {recursive:true});
writeFileSync(out, JSON.stringify(data, null, 2));
new Script(JSON.parse(read(out)).content);
console.log(out);
console.log(jsOut);
