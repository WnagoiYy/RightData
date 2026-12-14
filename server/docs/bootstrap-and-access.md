# 新实例、用户资料、系统菜单与默认大屏

本轮接口契约用于前后端开发联调；测试结果另见 `test/results/`。稳定页面标识保留，包括 `screen-resources`，只调整菜单名称和分组。

## 新实例初始化

首次成功启动依次准备系统表、示例库与 `sales_orders`、初始身份和两套已发布的大屏。默认角色为 `role:administrator`（管理员）和 `role:user`（普通用户）；初始管理员账号默认为 `admin`，测试账号为 `test`。管理员自定义账号恰为 `test` 时，测试账号使用 `test-user`。

管理员姓名为“管理员”，关联管理员角色并保留直接 `*` 权限；管理员默认可以使用所有菜单。测试用户姓名为“测试用户”，直接权限为空，通过普通角色获得系统概览、数据大屏、数据查询及两个示例大屏的访问权，并由这些可见页面和菜单取得示例数据读取能力，无需个人数据表授权。

测试用户密码支持启动环境变量 `RIGHTDATA_TEST_PASSWORD`（12–256 字符）；未指定时随机生成。初始密码保存在本机加密的 `test.credential` 中，使用 `RIGHTDATA_PRINT_INITIAL_TEST_PASSWORD=1` 的本机启动命令读取，HTTP 不提供初始密码。管理员密码读取方式保持不变。

初始化有完成记录，失败后重试，成功后重启不覆盖角色、资料、菜单、大屏或示例数据。早于该功能的旧实例若没有身份和大屏初始化记录、没有占用默认配置 ID，且配置的初始管理员仍启用并拥有直接管理员权限，会在升级启动时一次性补齐默认项。升级保留管理员密码和已有姓名，测试用户名已占用时创建 `test-user` 或后续可用名称，不改动原同名账号的密码及角色。`initial_defaults_upgrade_v1` 记录 pending/ready 状态，确保中断可继续、完成后不恢复主动删除的内容。

## 用户资料

`POST /api/v1/users`、`GET /api/v1/users`、`GET /api/v1/users/{id}`、登录、刷新会话及 `/auth/me` 支持完整用户资料。

| JSON 字段 | 含义 |
| --- | --- |
| `username`、`displayName` | 账号、姓名 |
| `phone`、`email` | 手机号、邮箱 |
| `company`、`department`、`section`、`position` | 公司、部门、科室/组、岗位（默认“员工”） |
| `roleIds`、`disabled` | 角色、停用状态 |
| `builtin`、`createdAt`、`updatedAt` | 只读的内置标记及创建/更新时间 |

`PATCH /api/v1/users/{id}` 更新资料和可选授权：省略字段保留，字符串 `""` 清空，权限/角色数组 `[]` 清空。本人可以更新资料，不能修改自身权限、角色或禁用状态；管理他人要求用户管理菜单及 `users.manage`。旧 `PUT /users/{id}` 授权接口继续兼容。

新建时通过 `password` 设置初始密码。登录时在 `username` 中提交账号或已登记的手机号，使用同一密码。手机号比对忽略空格、括号和短横线。非空手机号和邮箱必须唯一，账号与其他用户的手机号冲突时也会返回 409。

姓名最多 100 字符，手机号 32，邮箱 254，公司、部门和岗位各 128，科室/组 260。提交空岗位时使用“员工”。旧库升级时把原科室和工作组合入 `section`。

## 系统菜单

全部内置页面和分组都存入共享配置 `kind=menu`，与动态资源菜单一起通过菜单管理编辑。系统页面 ID 为 `page:<route key>`，分组 ID 为 `group:<group key>`。

系统菜单 body 在原有 `enabled/parentId/order/permissions/roleIds` 外包含：

```json
{"system":true,"page":"screen-resources","enabled":true,"parentId":"group:config","order":120,"permissions":["config.write","config.read"],"roleIds":[]}
```

系统分组没有 `page`。可修改名称、排序、页面所在的系统分组、启用状态和角色限制；不能删除内置项或改变其类型、页面标识、所需权限，也不能绑定成资源菜单。系统分组保持顶层。系统菜单保存继续使用现有 `PUT /configs/{id}`、版本号及 `Idempotency-Key`。

`GET /api/v1/menus` 登录即可调用：`items` 保留原动态资源菜单数组；新增 `systemItems` 为当前用户可见的系统分组及页面，条目包含 `id/name/parentId/order/system/page`。客户端据此生成内置导航，仅保留页面 key 到组件的映射。`page:overview` 也参与授权。系统概览和数据大屏固定在一级菜单，升级时迁移既有位置，菜单标识和角色授权保留。

`GET /api/v1/permission-menus` 使用同一批已保存菜单，`items` 中内置页面继续使用 `page:*` 授权 ID，动态资源继续使用 `menu:<配置ID>`。`groups` 按保存顺序单独返回全部系统分组的名称及启用/角色范围信息，供菜单权限表按层级展示；分组不属于可提交的授权项，即使当前用户没有其他业务页面，也能读取已保存的分组名称。角色菜单分配接口保持不变。菜单及角色变更会推进 `authzRevision`，后续请求重新解析权限。

业务数据授权以角色能力和有效菜单为准：读取由可见系统页面或动态资源菜单提供的 `data.read` 能力控制，写入、导出和结构变更分别要求 `data.write`、`data.export`、`schema.manage`。不再为用户配置数据集、表、行或列范围；旧实例中的 `grants` 记录仅保留兼容存储，不参与权限判断。

内置分组依次为权限管理、应用配置、资源中心、数据管理、系统日志。大屏配置（`page:screen-resources`）默认位于应用配置（`group:config`）下。系统设置（`page:system-settings`）保留原菜单授权和分组限制，服务端在 `systemItems` 中标记为 `hidden:true`，客户端仅在头像下拉菜单中提供弹窗入口。升级时仅替换对应菜单的旧默认名称，保留自定义名称、排序、分组和授权。

动态菜单可用 `hidden:true` 仅隐藏侧边导航入口，权限和资源绑定继续有效。两套默认大屏使用此标记，避免与“数据大屏”的选择器重复展示。

## 默认大屏与选择器

两套初始资源为：

- `example-screen-sales-pulse`：销售脉搏（默认）
- `example-screen-fulfillment-board`：履约作战板

二者都启用并发布 `1.0.0` ZIP 离线包，绑定 `example-query-sales-orders`，实时读取示例库；包通过现有完整性校验与受控数据桥运行。

`GET /api/v1/screens` 要求 `resources.read` 和数据大屏菜单，返回：

```json
{"items":[{"id":"example-screen-sales-pulse","name":"销售脉搏"}],"defaultScreenId":"example-screen-sales-pulse","version":1}
```

列表仅包含当前已启用、已发布且满足资源、菜单、角色权限的大屏。`defaultScreenId` 是当前用户可用的默认项；配置项停用或不可见时回退到列表第一项，无可用项时为 `null`。`version` 是共享默认选择的乐观版本。

`version` 不是目录修订号，停用大屏不会自动改变它。当前 `/auth/me` 的 `authzRevision` 在菜单、角色等授权变更时更新，也不能用来判定大屏配置或发布状态是否变化。客户端应在窗口重新获得焦点及定期刷新时重新读取目录，即使版本号相同也必须校验当前选中项；选中项失效时释放旧容器并切换可用默认项，`items: []`、`defaultScreenId: null` 时卸载旧容器。并发刷新或资源加载的迟到结果不得重新挂载已失效项。

停用后的新资源详情、普通用户资源包下载及绑定查询请求均重新校验访问资格并拒绝访问；已经显示在客户端的内容需要客户端主动释放。资源请求返回 403/404 后同样应使当前展示失效，再读取最新目录。

进入“数据大屏”后直接打开 `defaultScreenId` 对应的真实大屏容器，以紧凑下拉切换 `items`。资源详情、下载和取数继续走已有 `/resources/{id}`、`/screens/{id}/versions/{version}/download`、`/resources/{id}/execute`，不在普通页面提供配置编辑入口。

`PUT /api/v1/screens/default` 要求 `config.write` 和“大屏配置”菜单，带 `Idempotency-Key`，提交 `{"screenId":"...","version":1}`，返回 `{"screenId":"...","version":2}`。只能选择已启用、已发布、绑定在完整启用菜单链上且文件可用的大屏。版本冲突返回409；调用方仍有权限且目标仍存在时，相同幂等键的相同请求返回原回执。对应系统配置 `system:screen-default` 不允许通过通用配置接口直接改写或删除。
