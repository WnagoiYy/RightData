import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeConnectionAddress, encodeConnectionAddress, validateConnectionAddress } from '../../client/src/lib/connection-address';

test('address encoding matches rd1 format and preserves UTF-8', () => {
  assert.equal(encodeConnectionAddress('http://127.0.0.1:8003'), 'rd1:aHR0cDovLzEyNy4wLjAuMTo4MDAz');
  for (const address of ['http://127.0.0.1:8003', 'https://39.106.128.14', 'https://示例.测试/节点', 'http://[::1]:8003', '']) {
    const encoded = encodeConnectionAddress(` ${address} `);
    assert.equal(decodeConnectionAddress(encoded), address);
    assert.equal(encodeConnectionAddress(encoded), encoded);
    validateConnectionAddress(encoded);
  }
});

test('corrupt codes and unsupported protocols fail validation', () => {
  for (const value of ['rd1:', 'rd1:a', 'rd1:%%%', 'rd1:_w', 'rd1:Zh', 'rd1:aHR0cA==', 'ftp://example.com', 'not-an-address']) {
    assert.throws(() => validateConnectionAddress(value));
  }
  assert.equal(decodeConnectionAddress(' https://example.com '), 'https://example.com');
});
