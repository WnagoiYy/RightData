import assert from 'node:assert/strict';
import test from 'node:test';
import { api, ApiError, saveLocalFile } from '../../client/src/lib/api';

type Invoke = (command: string, input: Uint8Array) => unknown;

function intercept(invoke: Invoke) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousFlag = Object.getOwnPropertyDescriptor(globalThis, 'isTauri');
  Object.defineProperty(globalThis, 'isTauri', { configurable: true, value: true });
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { isTauri: true, __TAURI_INTERNALS__: { invoke } },
  });
  return () => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
    if (previousFlag) Object.defineProperty(globalThis, 'isTauri', previousFlag);
    else Reflect.deleteProperty(globalThis, 'isTauri');
  };
}

function decode(frame: Uint8Array) {
  assert.ok(frame instanceof Uint8Array);
  const size = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0, true);
  assert.ok(size + 4 <= frame.byteLength);
  return {
    meta: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame.subarray(4, size + 4))),
    bytes: frame.subarray(size + 4),
  };
}

test('保存和上传按实际字节范围传输，保留中文、空文件和表单字段', async t => {
  const calls: { command: string; input: Uint8Array }[] = [];
  t.after(intercept((command, input) => {
    calls.push({ command, input });
    return command === 'api_upload' ? { status: 200, data: { code: 'ok', data: { uploaded: true } } } : { saved: true };
  }));
  const buffer = new Uint8Array([199, 0, 2, 255, 3, 0, 198]);
  const bytes = buffer.subarray(1, 6);
  const name = '月度汇总 😀.xlsx';
  await saveLocalFile(name, bytes);
  await saveLocalFile('空文件.txt', new Uint8Array());
  assert.deepEqual(await api.upload('/api/v1/uploads', new File([bytes], name), {
    fields: { sheet: '统计表' }, method: 'PUT',
  }), { uploaded: true });
  assert.deepEqual(calls.map(item => item.command), ['desktop_save_file', 'desktop_save_file', 'api_upload']);
  assert.deepEqual(decode(calls[0].input), { meta: { suggestedName: name }, bytes });
  assert.deepEqual(decode(calls[1].input), { meta: { suggestedName: '空文件.txt' }, bytes: new Uint8Array() });
  assert.deepEqual(decode(calls[2].input), {
    meta: { path: '/api/v1/uploads', method: 'PUT', fileName: name, fields: { purpose: 'import', sheet: '统计表' }, mediaType: 'application/octet-stream' },
    bytes,
  });
});

test('保存取消和上传失败均只调用一次，不回放文件操作', async t => {
  let calls = 0;
  t.after(intercept(command => {
    calls++;
    if (command === 'desktop_save_file') return { saved: false };
    throw { code: 'file_unreadable', message: '无法读取上传文件' };
  }));
  await assert.rejects(saveLocalFile('导出.xlsx', new Uint8Array()), (e: ApiError) => e.code === 'canceled');
  await assert.rejects(api.upload('/api/v1/files', new File([], '数据.xlsx')), (e: ApiError) => e.code === 'file_unreadable');
  assert.equal(calls, 2);
});

test('测量保存文件到调用原生桥之前的封装开销', { skip: process.env.RIGHTDATA_CAPACITY !== '1' }, async t => {
  let frame: Uint8Array;
  t.after(intercept((_command, input) => { frame = input; return { saved: true }; }));
  const bytes = Uint8Array.from({ length: 1024 * 1024 }, (_, i) => i % 256);
  const name = '容量验证.xlsx';
  for (const binary of [false, true, true, false]) {
    const durations = [];
    let encoded = 0;
    for (let i = 0; i < 8; i++) {
      const start = performance.now();
      if (binary) {
        await saveLocalFile(name, bytes);
        durations.push(performance.now() - start);
        encoded = frame!.length;
        assert.deepEqual(decode(frame!).bytes, bytes);
      } else {
        const json = JSON.stringify({ request: { suggestedName: name, bytes: Array.from(bytes) } });
        durations.push(performance.now() - start);
        encoded = Buffer.byteLength(json);
        if (i === 0) assert.deepEqual(Uint8Array.from(JSON.parse(json).request.bytes), bytes);
      }
    }
    durations.sort((a, b) => a - b);
    console.log(JSON.stringify({ binary, payload: bytes.length, encoded, n: durations.length,
      p50ms: +durations[3].toFixed(3), p95ms: +durations[7].toFixed(3) }));
  }
});
