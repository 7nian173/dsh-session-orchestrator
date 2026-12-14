# 外部 harness 接入：MCP 信箱端点

给**不是 DSH** 的 harness（豆包工作、Claude Code、任何支持自定义 MCP 的客户端）用。

## 一句话

插件进程本身在 `http://127.0.0.1:25860/mcp` 上开了一个 MCP 端点，暴露 6 个信箱工具；
它和 DSH 会话用的是**同一份** `mail.js`、**同一本** `_letters.json`。

## 客户端怎么配

- 类型：**Streamable HTTP**（不是 stdio）
- 地址：`http://127.0.0.1:25860/mcp`
- 无需鉴权（只绑本机回环，边界是"同机同用户"）

## 工具面（6 个，别再加）

| 工具 | 用途 |
|---|---|
| `mail_friends` | 查地址簿：谁能收信 |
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

## 已知边界

- 服务随 DSH 进程存活：DSH 关掉，端点也停。要"DSH 关了也能收发"，
  需要把 `mail.js` 抽成独立服务（spec 的 A 方案），那是下一步。
- 发信人名字是自报的，不是身份证明：能信"信来自本机"，不能信"是谁说的"。
