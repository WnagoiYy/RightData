import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { groupDynamicMenus, type DynamicMenu } from '../../client/src/lib/navigation';

test('menu indexing preserves hidden nodes, sibling order, system parents and input order', () => {
  const menus: DynamicMenu[] = [
    { id: 'b', name: '乙', parentId: 'group:config', order: 1 },
    { id: 'a', name: '甲', parentId: 'group:config', order: 1 },
    { id: 'root', name: '根目录' },
    { id: 'hidden', name: '隐藏', hidden: true },
    { id: 'c', name: '丙', parentId: 'group:config', order: 0 },
  ];
  const groups = groupDynamicMenus(menus);
  assert.deepEqual(groups.get('')?.map(item => item.id), ['root']);
  assert.deepEqual(groups.get('group:config')?.map(item => item.id), ['c', 'a', 'b']);
  assert.deepEqual(menus.map(item => item.id), ['b', 'a', 'root', 'hidden', 'c']);
});

test('large menu traversal matches the previous recursive scan', () => {
  const menus: DynamicMenu[] = Array.from({ length: 2048 }, (_, i) => ({
    id: String(i), name: String(i), parentId: i < 32 ? '' : String(i % 32),
    hidden: i % 53 === 52, order: i % 7,
  }));
  function visit(children: (id: string) => DynamicMenu[]) {
    const ids: string[] = [];
    function walk(id: string) {
      for (const child of children(id)) {
        ids.push(child.id);
        walk(child.id);
      }
    }
    walk('');
    return ids;
  }
  const scan = () => visit(id => menus.filter(m => !m.hidden && (m.parentId || '') === id)
    .sort((a, b) => (a.order || 0) - (b.order || 0) || a.id.localeCompare(b.id)));
  const indexed = () => {
    const groups = groupDynamicMenus(menus);
    return visit(id => groups.get(id) || []);
  };
  assert.deepEqual(indexed(), scan());
  if (process.env.RIGHTDATA_CAPACITY === '1') {
    for (const run of [scan, indexed]) {
      const samples = Array.from({ length: 15 }, () => {
        const start = performance.now();
        run();
        return performance.now() - start;
      });
      console.log(run.name, 'median ms', samples.sort((a, b) => a - b)[7]);
    }
  }
});
