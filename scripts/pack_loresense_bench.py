"""Package a standalone, editable benchmark from the same sources as the extension."""
import json
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]
out = root / 'dist' / 'LoreSense-Bench-standalone.zip'
out.parent.mkdir(exist_ok=True)
engine = root / 'extension/st-tree-lore/engine'
modules = ['llm_stream', 'retrieval', 'storage', 'core_utils', 'librarian_memory',
           'loresense/worldbook_adapter', 'loresense/query_builder',
           'loresense/retrieval_engine', 'loresense/skill_builder']
cli = (root / 'scripts/bench_loresense.mjs').read_text(encoding='utf8')
cli = cli.replace('../extension/st-tree-lore/engine/', '../engine/')
assert '../engine/loresense/retrieval_engine.js' in cli
with ZipFile(out, 'w', ZIP_DEFLATED) as z:
    z.writestr('package.json', json.dumps({'private': True, 'type': 'module', 'engines': {'node': '>=18'}}))
    z.writestr('scripts/bench_loresense.mjs', cli)
    for script in ('bench_agentic.mjs', 'bench_menu.mjs', 'verify_loresense_bench.mjs'):
        z.write(root / 'scripts' / script, 'scripts/' + script)
    for mod in modules:
        z.write(engine / (mod + '.js'), 'engine/' + mod + '.js')
    z.write(root / 'LICENSE', 'LICENSE')
    z.write(root / 'benchmarks/README.md', 'README.md')
    z.write(root / 'benchmarks/loresense_public_sample.json', 'benchmarks/loresense_public_sample.json')
    z.writestr('Start.cmd', '@echo off\r\nchcp 65001 >nul\r\ncd /d "%~dp0"\r\nnode scripts/bench_loresense.mjs --menu\r\npause\r\n')
print(out)
