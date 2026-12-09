# MCP 传输适配器 · 信封与接口草案（v0.1）

> 2026-12-09 架构第 1 步。落实「统一内核 + 分流传输 + 单门面 + 单一权威入口」：
> 把邮箱的**信封**从现有 `letter` 结构显式化，给 MCP 传输适配器定接口形状。
> 本文件只定「形状」，不改现有代码行为。

## 一、一图看懂

```
                  ┌────────── 统一内核（信封 + 状态机 + 存储 + 工具）──────────┐
  发信方会话 ─────▶│  letter/envelope 唯一的权威账本（单写者）                  │
                  └───────────┬───────────────────────────────┬─────────────┘
                              │ 地址=本实例DSH会话              │ 地址=外部harness/GUI
                    内部传输（prompt+文件队列，现状）      外部传输（MCP 适配器）
                                                              │ send_envelope / read_reply
                                                              ▼
                                                      MCP 服务（总邮局/出站适配器）
```

判定只有一条：**看收信人地址属于哪**。不按「内部/外部功能」分。

## 二、信封 Schema（Envelope）

信封是**跨传输唯一不变的数据形状**。内部传输和 MCP 传输都收发它。字段来源对齐现有
`letter`（`lib/mail.js`），新增少量字段用于跨传输回链与审计。

### 2.1 字段

| 字段 | 类型 | 必填 | 说明 | 现有对应 |
|---|---|---|---|---|
| `v` | string | ✓ | 信封版本，如 `env/1` | 新增 |
| `mail_id` | string | ✓ | `M-YYYYMMDD-NNNN`，全局唯一，同时是幂等键 | `letter.id` |
| `type` | string | ✓ | `S-PROGRESS`/`R-PLAN-PROPOSAL`/`T-ASSIGN`/`S-ACK`/`S-TODO-NOTICE`/`S-EXPIRE`/… | `letter.type` |
| `from` | object | ✓ | `{ name, sessionId, cwd, platform }` 发信方身份（**platform** 供 token 分账，如 DSH/Claude Code） | `from/fromSession/fromCwd/platform` |
| `to` | object | ✓ | `{ name, sessionId, cwd, platform, external? }` 收信方身份；`external:true` 表示无会话外部角色 | `to/toSession/toCwd/toPlatform` |
| `subject` | string |  | 标题（外部 GUI 用） | 新增（MCP `subject`） |
| `body` | string | ✓ | 正文 | `letter.body` |
| `expects` | enum |  | `none` / `ack` / `decision`（默认 `ack`） | `letter.expects` |
| `urgent` | bool |  | 加急（P1） | `letter.urgent` |
| `tier` | enum |  | `P0`-`P3`（可派生，传输可不必携带） | `tierOf()` |
| `evidence` | array |  | `[{path,line,quote}]` 可 diff 的证据 | `letter.evidence` |
| `links` | object |  | 关系：`{ ack_of?, expire_of?, todo_of?, reply_of?, original? }` | `ackOf/expireOf/todoOf` |
| `timeline` | object |  | 见 2.2（只增不改） | 各 `*At` 字段 |
| `status` | string |  | 内部状态机状态（`pending/pushed/delivered/acked/blocked/expired/done`） | `letter.status` |
| `transport` | object |  | `{ kind: 'internal'|'mcp', ref?: {endpoint, message_id} }` | 新增 |

### 2.2 timeline（时间线，全部 ISO 8601，只增不改）

```json
{
  "sent_at": "...", "pushed_at": null, "delivered_at": null, "read_at": null,
  "opened_at": null, "acked_at": null, "blocked_at": null, "steered_at": null,
  "reminder_log": [ { "at": "...", "kind": "normal|escalate" } ]
}
```

> 与现有 `sentAt/deliveredAt/readAt/openedAt/ackedAt/blockedAt/steeredAt/reminderLog` 一一对应。

### 2.3 例子

```json
{
  "v": "env/1",
  "mail_id": "<示例-mail-id>",
  "type": "T-ASSIGN",
  "from": { "name": "lead", "sessionId": "session-xxxx", "cwd": "<工作区>" },
  "to":   { "name": "豆包工作-console-工兵", "sessionId": "external:doubao-dsh-console", "cwd": "<对方工作区>", "external": true },
  "subject": "DSH → 豆包",
  "body": "请刷新只读桥状态……",
  "expects": "ack",
  "links": {},
  "timeline": { "sent_at": "2026-12-09T19:54:23+08:00", "reminder_log": [] },
  "status": "pending",
  "transport": { "kind": "mcp", "ref": { "endpoint": "100.108.214.59:8789", "message_id": "<适配器-msgid>" } }
}
```

## 三、分流规则（唯一判定）

```
resolve(to):
  if to.sessionId 指向本实例的一个 DSH 会话（有真实 sessionId，无 external: 前缀）
      → 内部传输（prompt + 文件队列）             ← 插件现状，不动
  else if to.external === true 或 to.sessionId 是 external: 前缀 / 解析到远端 harness
      → 外部传输（MCP 适配器）
```

- 内部 → 外部、外部 → 内部，**都收敛到同一封信的同一本账**（发起方账本）。
- 任何一侧失败，信件状态仍在账本里可查，不"发出即消失"。

## 四、MCP 适配器接口草案（总邮局侧，只搬信封+取回回复）

> 只回传**传输级事实**，不复制状态机。命名沿用「`<平台>-<作用域>-<目标>`」，将来如 `muse-win-豆包`。

### 4.1 `send_envelope(envelope) -> SendResult`

请求：整个 envelope（不拆字段）。
响应：
```json
{ "ok": true, "status": "sent|busy|duplicate_skipped|denied|invalid|failed|timeout",
  "message_id": "<信封 mail_id 或适配器 msgid>", "transport_ref": { "endpoint": "...", "message_id": "..." },
  "error": null }
```
- 幂等：以 `mail_id` 为幂等键（内部映射到适配器 `message_id`）。
- 并发：同一目标串行（沿用 `.send.lock` 思路）。
- 只允许来自**插件适配器**的调用（见第五节防双入口）。

### 4.2 `read_reply(mail_id, timeout_ms?) -> ReplyResult`

```json
{ "ok": true, "status": "pending|ready|timeout",
  "reply": { "text": "...", "at": "...", "segments": ["...", "..."] } | null,
  "error": null }
```
- 关联：用 `mail_id` 内嵌在发送正文里的标记 + 对话 DOM 顺序，取「该发送气泡之后、下一个我方气泡之前」的对端气泡。
- 流式：等生成结束（无变化 N 秒/停止按钮消失）再返回 `ready`。
- 去重：回复文本按 `mail_id` 只回传一次。

### 4.3 `transport_status(mail_id?) -> TransportStatus`

```json
{ "ok": true, "in_flight": 0, "in_transit": 0, "queue_count": 0,
  "active": null, "last": { "message_id": "...", "status": "sent", "ok": true, "error": null, "finished_at": "..." },
  "updated_at": "..." }
```
（即现有 `muse_win` `/status` 的字段，全部保留。）

### 4.4 `enroll(identity) -> { ok, token }`

远端 harness/适配器向总邮局登记自身身份（已有 `/enroll` 雏形）。身份注册的**权威**仍在插件侧，MCP 只做传输层握手。

## 五、双入口防护（关键）

MCP 以插件形式挂到总控台后，**绝不允许它成为可以绕过插件的第二个发信口**：

1. **来源鉴权**：MCP `send_envelope` 只接受携带「插件适配器身份」的请求（内部 token / mTLS / 白名单来源）。外部 UI 不能直接调它发信。
2. **先登记后发送**：插件适配器在调 `send_envelope` 前，必须先在本地账本登记这封信（拿到 `mail_id`）；MCP 回传的 `transport_ref` 写回该信。**没有账本记录的信，不允许经 MCP 发出。**
3. **单一账本**：总控台 UI 只调插件的门面 API；插件决定走内部还是 MCP。UI 不持有第二个账本。
4. **可观测一致**：`transport_status` 的 `last.status == sent` 才把本地信标完成；`failed/busy` 读 `error`，不静默重试。

## 六、与现有实现的映射（演进，不是重写）

| 现有 | 复用为 |
|---|---|
| `lib/mail.js` `letter` 对象 | 即信封原型；本草案把它显式化为 `env/1` |
| `mailbox_pick` / `mailbox_reply` | 外部客户端「取件/投回」已是信封取向，扩展即可 |
| `mail_metrics` / `mail_events` | 状态暴露面（账本侧）；与 `transport_status` 互补 |
| `muse_win` 的 `send_message`/`status` | 改为收/发**信封**，补 `read_reply` |
| `writeExternalDrop` / `external-outbox` | 外部传输的「落盘通道」之一（简易模式）；正式走向 MCP `send_envelope` |

## 七、落地 TODO

1. （本文件）信封 schema 显式化。✔
2. 抽一个 `envelope.js`（序列化/校验/`letter ↔ envelope` 转换），插件内部先接上（不改变行为）。
3. MCP 适配器：`send_message` → 收信封；新增 `read_reply`（先本地 CDP 验证关联算法）。
4. 插件外部传输适配器：external 地址 → `send_envelope`；轮询 `read_reply` → 投回原会话。
5. 总控台作为单一门面客户端。
6. MCP 挂载时的来源鉴权（防双入口）。

## 八、待人类拍板

- [ ] `mail_id` 是否直接用作 MCP 的幂等键（建议是）。
- [ ] 回复是「回成一封新信」还是「对原信 ack」（建议：默认 ack 结案 + 可选回信）。
- [ ] 总控台 UI 的发送动作，是纯调插件门面（建议是），还是保留 MCP 直发（不建议）。
