# 外部 harness 接入：MCP 信箱端点

给**不是 DSH** 的 harness（豆包工作、Claude Code、任何支持自定义 MCP 的客户端）用。

## 一句话

插件进程本身在 `http://127.0.0.1:25860/mcp` 上开了一个 MCP 端点，暴露 10 个工具；
它和 DSH 会话用的是**同一份** `mail.js`、**同一本** `_letters.json`。

## 客户端怎么配

- 类型：**Streamable HTTP**（不是 stdio）
- 地址：`http://127.0.0.1:25860/mcp`
- 无需鉴权（只绑本机回环，边界是"同机同用户"）

## 工具面（10 个）

| 工具 | 用途 |
|---|---|
| `mail_friends` | 扁平地址簿：名字 + sessionId（旧接口，保留兼容） |
| `mail_peers` | 通讯录：无参给平台，给平台给工作区，给平台+工作区给成员，给 name 给单人；每行带 kind 与能力 |
| `harness_guide` | 某个 harness 怎么接：命中适配包给配置片段/钩子事件，未命中给自测四问 |
| `peer_register` | 自报或改自己那一行（platform/workspace/role/cwd/capabilities），只能改自己 |
| `mail_send` | 发信：`owner`（自己）、`peer`（对方）、`type`、`expects`、`body` |
| `mailbox_pick` | 取自己工作区 `external-outbox` 里的待收信件（标记 pickedBy，不改状态） |
| `mailbox_reply` | 回执：写一条 ack 请求进对方工作区 |
| `mail_read` | 读正文（唯一会把信推进到 read 的动作）。**必须带 `reader`（自己的地址）**，否则打开不算数（openedAt 空） |
| `mail_status` | 按 mailId 查单封状态 |
| `mail_ack` | 结案（只有发信方该关） |

## 三条规矩（来自 `docs/design/email-mcp-spec.md`）

1. **单实例即单写者**：端口被别的进程占着时，本实例会明确报错并**不提供服务**，
   绝不在本地再写一份账本。看到 `port 25860 already in use` 就是已有写者在跑。
2. **不用 stdio**：stdio 下每个客户端会拉起自己的一份 server，状态立刻分裂。
3. **`picked` ≠ `read` ≠ `acked`**：取件只代表"拿到了"，读正文才推进 read，
   结案权在发信方。

## 对外部角色的要求

它必须在好友表里有名字且带 `cwd`（自己的收信箱目录），否则投递会返回
`external-no-cwd`。名字约定 `external:<平台>-<作用域>-<角色>`。

## 通道能力（0.4.0）

好友表每行带四项能力：`cli`（能跑命令）、`hooks`（有每步钩子）、
`pull`（`prompt`/`mcp`/`file`/`none`）、`wake`（`prompt`/`none`）。

投递只看两条：能叫醒 → 推上下文；叫不醒但能自己拉 → 落盘；
**两条都没有 → 直接返回 `E_NO_CHANNEL`**，不写一封没人取的信。
自报入口是 `peer_register`（MCP 工具），也可以让本机这边改 `friends.json`。

## 端点自身状态

`GET /session-bridge/mcp` → `{listening, port, tools, since, lastError, version}`。
热重载后通道没起来时先看这里：`EADDRINUSE` 说明旧实例没放开端口（0.4.0 起 `dispose` 会 `closeAllConnections`）。

## 已知边界

- 服务随 DSH 进程存活：DSH 关掉，端点也停。要"DSH 关了也能收发"，
  需要把 `mail.js` 抽成独立服务（spec 的 A 方案），那是下一步。
- 发信人名字是自报的，不是身份证明：能信"信来自本机"，不能信"是谁说的"。
