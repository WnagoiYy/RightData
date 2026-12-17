import { defineConfig } from 'wxt';

export default defineConfig({
  // ExcelJS's XML character ranges contain Unicode noncharacters. Chromium's
  // extension loader rejects those literal scalars although UTF-8 decoders allow
  // them. Keep them as JS escapes; runtime semantics and Chinese UI are unchanged.
  vite: () => ({ build: { rolldownOptions: { output: { charset: 'ascii' } } } }),
  manifest: {
    name: 'DACP SQL 工作台',
    description: 'SQL 页签恢复、AI SQL 会话、不限行查询、结果复制与 Excel 导出。',
    icons: {16:'icon.png',32:'icon.png',48:'icon.png',128:'icon.png'},
    optional_host_permissions: ['https://*/*'],
    permissions: ['storage', 'unlimitedStorage', 'clipboardWrite', 'scripting', 'cookies'],
    host_permissions: ['http://135.10.141.31/*'],
    web_accessible_resources: [{
      resources: ['options.html','chunks/*','assets/*'],
      matches: ['http://135.10.141.31/*'],
    }],
  },
});
