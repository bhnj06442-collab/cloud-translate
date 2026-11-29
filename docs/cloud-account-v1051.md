# v1.0.51 CloudAccountService 集成契约

实现文件：[cloud-account-service.js](../cloud-account-service.js)。它是一个不依赖 Electron 的 CommonJS 主进程服务；父 `main` 只需注入 Electron 的 `net`、`safeStorage` 以及本地账户/额度依赖即可。

## 构造

```js
const { CloudAccountService } = require('./cloud-account-service.js');

const cloudAccount = new CloudAccountService({
  net,                         // Electron net；必须提供 net.fetch
  safeStorage,                 // Electron safeStorage，可为 null
  readRecord,                  // 同步：返回旧账户记录或 null
  writeRecord,                 // 同步或 Promise：原子保存账户记录
  quotaLedger,                 // 需要 summary()；迁移时只读 balance/consumed
  getBaseUrl: () => CLOUD_URL, // 生产 HTTPS；开发测试可注入 localhost
  onAuthChanged: (state) => {},
  onQuotaChanged: (summary) => {}
});
```

`readRecord()` 仍兼容旧记录 `{ username, salt, hash, loggedIn, ... }`。父 main 的 `writeRecord` 应继续使用临时文件 + rename，并以 `0600` 创建/保留账户文件；服务无法从注入的闭包中改变父 main 的文件权限。

`getBaseUrl()` 的生产值必须为 `https://...`。仅 `localhost`、`127.0.0.1`、`::1` 允许使用 HTTP，供开发测试注入；空值、非法 URL 和非 HTTPS 生产 URL 都视为未配置。服务不会使用全局 `fetch`，所有请求都通过注入的 `net.fetch`。

## 安全存储与状态

迁移或登录成功后，服务把服务器 token 保存到本地账户记录：

- `safeStorage.isEncryptionAvailable()` 为真时，token 写入 `cloudTokenEncrypted`（base64 编码的 safeStorage 密文），`cloudTokenStorage: "safeStorage"`。
- 没有 safeStorage 或加密失败时，才写入 `cloudTokenFallback`，并标记 `cloudTokenStorage: "file0600-fallback"`。这是明确的“仅本机文件 0600 fallback”，不是云端或跨设备凭据；父 main 必须确保账户文件为 0600。
- `publicState()`、`status()`、回调、错误和测试返回值都不包含 token、密码、旧 credential hash 或 Authorization header。
- 注册、迁移成功后删除本地 `salt/hash`。迁移请求可以发送不可逆的 `legacySalt/legacyHash`，但不发送 raw password、`unlimited` 或任何聊天正文。
- 已迁移 token 遇 `401`、`DISABLED` 或 `REVOKED` 时清除本地登录态和 token，并删除残留旧 `salt/hash`，设置迁移闸门；不会拿旧 hash 自动重新迁移绕过撤销/停用。

`publicState()` 和同步 `status()` 的返回值严格为：

```js
{
  username: string,
  hasAccount: boolean,
  authenticated: boolean, // 本地 loggedIn；临时断网不会被动清除
  cloudStatus: 'connected' | 'ready' | 'degraded' | 'disabled' |
    'revoked' | 'signed-out' | 'unconfigured' | 'legacy-local' | 'conflict'
}
```

登录升级后的云服务不可用时，本地 `loggedIn` 不会因为暂时离线被强制退出；但云额度操作不会因此放行。没有 base URL、旧账户尚未迁移或 token 无法验证时，`reserve()` 默认返回 `CLOUD_UNAVAILABLE`/相应安全错误，不调用本地 `quotaLedger.reserve()`，不提供离线无限翻译。父任务如果明确选择本地 fallback，必须由父 main 自己调用本地账本并向 UI 明确展示 degraded 状态。

## 方法契约

### `register(username, password)` / `register({ username, password })`

调用 `POST /api/client/register`，请求体严格为 `{ username, password }`，超时 15 秒。只有收到 `{ ok: true, token, account }` 后才创建本地账户记录；云端失败、网络失败或 `ACCOUNT_CONFLICT` 都不会创建/覆盖本地记录。成功后本地只保存用户名、登录态、云端安全快照和加密 token，不保存注册密码的本地 salt/hash。

返回 `{ ok, state, account?, summary? }`，其中 `account` 已移除 token、密码和 credential hash。

### `login(username, password)` / `login({ username, password })`

- 旧的未迁移记录：先在本地用已有 `salt/hash` 验证密码，验证成功后调用迁移；迁移请求不包含 raw password。迁移成功删除本地 `salt/hash`。
- 已迁移记录：只调用云端 `POST /api/client/login`，请求体 `{ username, password }`，超时 15 秒；不使用本地 hash 验证，也不在登录请求中携带可能已经撤销的旧 Authorization。

同名迁移冲突返回 `code: "ACCOUNT_CONFLICT"`，不覆盖本地 `loggedIn` 会话；之后云额度接口仍必须得到可用云 token 才能继续。认证失败、停用或撤销会清除 `loggedIn`，网络失败不会强制退出已有本地会话。

### `logout()`

有 token 且云端已配置时尽力调用 `POST /api/client/logout`（空 JSON 对象）；无论网络是否成功，都会清除本地 token 并写入 `loggedIn: false`。保留安全的 `cloudAccount`/迁移标记，方便之后正常云端登录；不会自动恢复旧 hash。返回 `{ ok: true, cloudOk, state }`。

### `ensureMigration()`

只迁移 `loggedIn: true` 且同时存在 `username/salt/hash` 的旧记录。固定请求：

```http
POST /api/client/migrate
Content-Type: application/json

{
  "username": "...",
  "legacySalt": "...",
  "legacyHash": "...",
  "balance": 880,
  "consumed": 120
}
```

`balance/consumed` 来自 `quotaLedger.summary()`；不会发送 `granted`、`unlimited`、preview、聊天文本或 raw password。服务器返回 `{ ok: true, token, account }` 后写入云会话并删除旧 `salt/hash`。不存在用户、未登录、无 base URL、同名冲突或迁移闸门开启时返回对应安全错误。

### `refreshMe({ force = true })`

`refreshMe()` 是 single-flight：并发调用共享同一个 Promise。若有 token，调用 `GET /api/client/me`，默认 10 秒超时；成功后写入安全的 `account/summary` 主缓存，并按“取消优先”顺序重放 pending outbox。若是 `401/disabled/revoked`，按上文清除认证；若是断网/超时，保留本地登录态并将 cloud status 设为 `degraded`。

传 `{ force: false }` 时，如果已处于重连 backoff 窗口，返回 `code: "BACKOFF"` 和 `retryAt`，不重复打满网络。网络失败 backoff 从 1 秒指数增长，最多 30 秒；成功后复位。启动时服务构造函数不触网，父 main 可在不阻塞启动的异步流程里调用 refresh。

### `reserve(chars, meta = {})`

必须先拥有可验证的云 token；旧未迁移用户会尝试一次受保护迁移，不能离线放行。调用：

```http
POST /api/client/quota/reserve

{
  "chars": 120,
  "requestId": "crypto.randomUUID()",
  "draftId": "optional-draft-id",
  "meta": {
    "kind": "send",
    "app": "whatsapp",
    "tab": "chat-1",
    "source": "en",
    "target": "zh"
  }
}
```

`draftId` 为空时省略；`meta` 只允许 `kind/app/tab/source/target`，故意不复制 `preview`、`text`、`content`、`message` 等字段，不上传完整聊天正文。返回值形状：

```js
{
  ok: true,
  token: reservationId,       // 额度预占 token，不是登录 token
  reservationId,
  summary?,
  commit: async () => ({ ok, action: 'commit', reservationId, ... }),
  release: async () => ({ ok, action: 'cancel', reservationId, ... })
}
```

服务器响应可使用 `id`、`reservationId` 或 `reservationToken`，服务统一为 `reservationId`。服务器返回的 `account/summary` 会写入主缓存并通过 `onQuotaChanged` 通知父 main；summary 保留 `balance/consumed/granted/unlimited` 等字段，`unlimited` 明确为布尔值。

### `commit()` / `release()` 与 pending outbox

结算固定调用：

```http
POST /api/client/quota/commit
{ "reservationId": "..." }

POST /api/client/quota/cancel
{ "reservationId": "..." }
```

每个 reservation 的 commit/release 幂等：同一操作重复调用不会重复发请求。网络失败/超时/未配置 URL 时：

- 不调用本地 `quotaLedger.consume()`，不自动本地扣费；
- 把 `{ id, action, reservationId, createdAt }` 持久化到本地 `pendingOutbox`；
- 返回 `{ ok: false, pending: true, ... }`；
- 如果尚未送达的 commit 随后收到用户取消，先移除 commit，排入 cancel，确保“取消优先”。

下次 `refreshMe()` 成功连接后先重放 cancel，再重放 commit；请求使用固定 `reservationId`，服务端应按该 id 做幂等。认证失效不会伪造本地扣费，也不会把撤销 token 恢复为旧 hash。

### `records(query)` / `adjustments(query)`

两者都要求云 token，分别调用：

- `GET /api/client/quota/records?page&...`
- `GET /api/client/quota/adjustments?page&...`

支持 `page/pageSize/from/to/kind/keyword`，adjustments 另支持 `reason/sort`。返回统一安全形状：

```js
{ ok: true, rows, page, pages, total, sum? }
```

响应中的 token、密码或 credential hash 会被移除；网络错误、401、停用和撤销按统一认证/云状态规则返回。

### `cloudStatus(options)`

这是异步状态查询：无 token 时不触网，返回 `{ ok, status, configured, authenticated, migrated, tokenStorage, account?, summary? }`；有 token 时调用 `refreshMe()` 并返回安全快照。`tokenStorage` 只可能是 `safeStorage`、`file0600-fallback` 或 `none`，不会返回 token 本身。

## 回调约定

`onAuthChanged(state)` 只收到 `publicState()` 的四个安全字段。`onQuotaChanged(summary)` 只收到去敏后的额度摘要，至少应在云端 register/login/migrate/me/reserve/commit/cancel 响应携带 summary 时更新。回调异常会被服务吞掉，不会破坏账户或结算流程。

## 测试

异步 mock-fetch 单测位于 `/tmp/test-v1051-cloud.js`，覆盖：

1. 旧账户迁移只上传不可逆 salt/hash、没有明文密码和 unlimited，成功后删除本地旧 hash；
2. `ACCOUNT_CONFLICT` 不覆盖本地记录；
3. `REVOKED` 清除会话且不自动重新迁移；
4. safeStorage 密文保存及 0600 fallback 的明确状态；
5. reserve 的 requestId/meta 过滤、commit/cancel 幂等、网络失败 pending outbox、取消优先和 refresh 重放；
6. 无 user record 不触网且返回安全错误。

```bash
node --check /home/ubuntu/helloworld/cloud-account-service.js
node /tmp/test-v1051-cloud.js
```

预期最后一行：`all 6 cloud account tests passed`。
