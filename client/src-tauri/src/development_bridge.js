const ctx = JSON.parse(__input);
const __preview = ctx.preview;
let __previewRead = false;
Object.defineProperty(ctx, 'preview', {
  enumerable: true, configurable: true,
  get() { __previewRead = true; return __preview; }
});
function rpc(...args) {
  const result = JSON.parse(__rpc(JSON.stringify(args)));
  if (result.error) throw new Error(result.error);
  return result.data;
}
const http = {
  get: (url, options) => rpc("get", url, null, options),
  post: (url, body, options) => rpc("post", url, body, options),
  xlsx: (url, options) => rpc("xlsx", url, null, options),
  download: (url, options) => rpc("download", url, null, options)
};
const csv = { parse: (text, sep = ",") => rpc("csv", text, sep) };
const sleep = ms => rpc("sleep", ms);
function pack(data) {
  if (Array.isArray(data)) data = {rows:data};
  if (!data || !Array.isArray(data.rows)) throw new Error("请返回对象数组或 {columns, rows}");
  if (data.truncated || (data.rowCount != null && Number(data.rowCount) !== data.rows.length))
    throw new Error("脚本返回的数据不完整，请取全后再导入");
  return JSON.stringify({previewRead:__previewRead,columns:data.columns ?? Object.keys(data.rows[0] ?? {}), rows:data.rows});
}
