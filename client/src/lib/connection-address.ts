const PREFIX = 'rd1:';
const INVALID_ADDRESS = '请输入有效的 HTTP/HTTPS 地址或 rd1: 地址编码';

/** rd1: + unpadded Base64URL of UTF-8. This is reversible obfuscation. */
export function encodeConnectionAddress(value: string): string {
  const address = decodeConnectionAddress(value);
  if (!address) return '';
  const bytes = new TextEncoder().encode(address);
  return PREFIX + btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeConnectionAddress(value: string): string {
  const address = value.trim();
  if (!address.startsWith(PREFIX)) return address;
  const payload = address.slice(PREFIX.length);
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(payload) || payload.length % 4 === 1) throw new Error();
    const bytes = Uint8Array.from(atob(payload.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const canonical = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    if (canonical !== payload || !decoded.trim() || decoded.startsWith(PREFIX)) throw new Error();
    return decoded.trim();
  } catch { throw new Error(INVALID_ADDRESS); }
}

export function validateConnectionAddress(value = ''): void {
  if (!value.trim()) return;
  try {
    const url = new URL(decodeConnectionAddress(value));
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) throw new Error();
  } catch { throw new Error(INVALID_ADDRESS); }
}
