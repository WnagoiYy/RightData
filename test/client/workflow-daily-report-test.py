"""Isolated replay through the same five-result/two-file example Python scripts."""
import hashlib
import importlib.util
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
root = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('worker', root / 'client/src-tauri/src/workflow_worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
project = Path(sys.argv[1]).resolve()
date = sys.argv[2]
feed = project / '投料' / date
work = root / 'test/results/workflow-daily-report'
files = [p for name in ['01_配置', '02_SQL', '03_脚本', '04_模板', '投料/' + date] for p in (project / name).rglob('*') if p.is_file() and '__pycache__' not in p.parts]
before = {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in files}
sources = {}
for name in ['权益', 'MobileAI', '个人产品', '场景搭载', '云盘资产活跃']:
    path = next(feed.glob(name + '*.xlsx'))
    rows = worker.read_xlsx(path)
    sources[name] = dict(columns=list(rows[0]), rows=rows)
config = dict(projectPath=str(project), workspacePath=str(work), taskid=date,
    sourceResults=sources, inputs={'家庭产品室日报': str(next(feed.glob('家庭产品室日报*.xlsx'))), '移动云盘外部参数': str(next(feed.glob('移动云盘外部参数*.txt')))})
flow = json.loads((root / 'deploy/examples/dacp-daily/product-daily.flow.json').read_text(encoding='utf8'))['job']['flow']
def call_script(node_id, arguments):
    node = next(n for n in flow['nodes'] if n['id'] == node_id)
    namespace = {}
    exec(node['data']['config']['script'], namespace)
    return namespace['main'](**arguments)
prepared = call_script('report',config)
result = call_script('publish',dict(projectPath=str(project),taskid=date,**prepared))
after = {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in files}
assert before == after, 'Reference inputs changed'
result.update(mode='isolated-replay', sourceFilesUnchanged=len(files), queryResultRows={name: len(value['rows']) for name, value in sources.items()})
(work / 'verification.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps(result, ensure_ascii=False))
