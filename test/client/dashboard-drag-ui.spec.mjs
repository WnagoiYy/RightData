import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

for (const [device, label, breakpoint] of [['desktop', '电脑', 'lg'], ['tablet', '平板', 'md'], ['mobile', '手机', 'sm']]) {
  test(`图标拖入${label}画布定位、避让、取消并保存`, async ({ page }, testInfo) => {
    const control = await installNativeMock(page);
    await page.goto('/#dashboards');
    await page.getByRole('button', { name: '新增看板', exact: true }).click();
    const editor = page.getByRole('region', { name: '看板编辑', exact: true });
    await editor.getByText(label, { exact: true }).click();
    const icon = editor.getByRole('button', { name: '添加指标卡', exact: true });
    const canvas = editor.locator('.dashboard-canvas');
    const widgets = editor.locator('.dashboard-widget');
    const startDrag = async () => {
      const source = await icon.boundingBox();
      await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
      await page.mouse.down();
      await page.mouse.move(source.x + source.width / 2 + 12, source.y + source.height / 2, { steps: 3 });
    };
    await expect(canvas).toBeVisible();
    const canvasBox = await canvas.boundingBox();
    const target = { x: canvasBox.x + Math.min(260, canvasBox.width / 2), y: canvasBox.y + 220 };
    for (let index = 0; index < 2; index++) {
      await startDrag();
      await page.mouse.move(target.x, target.y, { steps: 20 });
      const preview = editor.locator('.dashboard-drop-preview');
      await expect(preview).toBeVisible();
      await expect.poll(() => preview.evaluate(node => {
        const style = getComputedStyle(node);
        return Math.max(Math.abs(parseFloat(style.left) - parseFloat(node.style.left)), Math.abs(parseFloat(style.top) - parseFloat(node.style.top)));
      })).toBeLessThan(0.1);
      const expectedPosition = await preview.boundingBox();
      await page.mouse.up();
      await expect(widgets).toHaveCount(index + 1);
      await expect(preview).toHaveCount(0);
      await expect.poll(async () => {
        const actual = await widgets.nth(index).boundingBox();
        return Math.max(Math.abs(actual.x - expectedPosition.x), Math.abs(actual.y - expectedPosition.y));
      }).toBeLessThan(2);
    }
    const first = await widgets.nth(0).boundingBox();
    const second = await widgets.nth(1).boundingBox();
    expect(second.y).toBeGreaterThanOrEqual(first.y + first.height);
    await startDrag();
    await page.mouse.move(target.x, target.y, { steps: 20 });
    await expect(editor.locator('.dashboard-drop-preview')).toBeVisible();
    await page.mouse.move(300, 30, { steps: 15 });
    await page.mouse.up();
    await expect(editor.locator('.dashboard-drop-preview')).toHaveCount(0);
    await expect(widgets).toHaveCount(2);
    await startDrag();
    await page.mouse.move(target.x, target.y, { steps: 20 });
    await expect(editor.locator('.dashboard-drop-preview')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(editor.locator('.dashboard-drop-preview')).toHaveCount(0);
    await expect(widgets).toHaveCount(2);
    await icon.click();
    await expect(widgets).toHaveCount(3);
    await editor.getByLabel('看板名称', { exact: true }).fill(`拖放验证${device}`);
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await expect.poll(() => [...control.configs.values()].find(item => item.name === `拖放验证${device}`)?.version).toBe(1);
    const saved = [...control.configs.values()].find(item => item.name === `拖放验证${device}`);
    expect(saved.body.widgets[0].layouts[breakpoint].y).toBeGreaterThan(0);
    const layout = structuredClone(saved.body.widgets.map(widget => widget.layouts));
    await page.reload();
    await page.locator('.rd-config-name-button').filter({ hasText: saved.name }).click();
    await expect(widgets).toHaveCount(3);
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await expect.poll(() => control.configs.get(saved.id).version).toBe(2);
    expect(control.configs.get(saved.id).body.widgets.map(widget => widget.layouts)).toEqual(layout);
    if (device === 'desktop') await editor.screenshot({ path: testInfo.outputPath('dragged-widgets.png') });
  });
}
