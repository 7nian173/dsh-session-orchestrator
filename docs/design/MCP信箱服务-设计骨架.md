# MCP 信箱服务 · 设计骨架

> **状态：骨架 / 三个决策待人类裁决。**
> 文中标 `【待决】` 的地方是**尚未定案**，不要当成已决事项实现。
> 本文件只定「形状」，不定那三个点。

## 一、为什么需要它

DSH 内部会话之间用信箱通信（`sessionController.prompt` + 可靠层）。
但有些外部 agent **不是 DSH 会话**、**也用不了 CLI**——比如豆包工作（GUI 应用，登录态锁在 Chromium profile）。

它们没法被 `prompt`，只能靠外部桥接轮询目录取件。现在这套（`external-outbox/`）能用，但**没有取件确认**：

- 桥接取走后，插件不知道「对方拿到没有」
- 发信方在 `mail_list` 里永远看到 `pushed`
- 信使会一直发「发件提醒」催

MCP 信箱服务要解决的正是**取件与投回的显式化**。

## 二、边界（这一节已定，来自人类）

| 客户端类型 | 判定依据 | 走什么 |
|---|---|---|
| **DSH 原生会话** | 有真实 `sessionId`（无 `external:` 前缀） | `sessionController.prompt` + 信箱可靠层（**现有，不动**） |
| **有 CLI 的外部 harness** | 无 `external:` 前缀、好友表里 `noCliReason` 为空 | 外部自己调 CLI，**不经过本插件** |
| **无 CLI 的外部 GUI**（豆包工作、反重力） | `external: true` **且** `noCliReason` 非空 | **MCP 信箱服务**（本文件） |

**判断顺序：先看是不是 DSH 会话 → 再看 noCliReason。**

### 为什么必须三分而不是两分

人类原话是「有 CLI 的直接对话，无 CLI 的走 MCP」。但**这条对 DSH 会话不成立**：

DSH 会话有 CLI，可内部通信仍必须走信箱——因为它要的是
**回执语义 / 背压 / 待办催收 / 群路由**。「有 CLI」不等于「有稳定的对话通道」。

若按两分法，会有人拿「它有 CLI」把 DSH 会话从信箱里摘出去，那是倒退。

### 注册字段（好友表）

```json
"豆包工作-console-工兵": {
  "sessionId": "external:doubao-dsh-console",
  "cwd": "D:\\dshdata\\本地\\dsh-console",
  "external": true,
  "noCliReason": "DoubaoWork 是 GUI 应用，无命令行入口，登录态锁在 Chromium profile",
  "adapter": "mcp-mailbox",
  "registeredAt": "2026-12-04T...",
  "registeredBy": "dsh-Super-agent-Lead"
}
```

- `noCliReason` —— 边界是**配置出来的，不是猜出来的**
- `adapter` —— 显式声明走哪条通道，避免代码里写 `if (platform === '豆包')`
- `registeredAt` / `registeredBy` —— 出事能追是谁判断它「没有 CLI」

## 三、只暴露两个工具（这一节已定）

```
mailbox_pick                    → 取走待处理的信
mailbox_reply(mailId, result)   → 把结果投回
```

**不暴露**：完整状态机、背压、催收、群组路由。那些是给 DSH 内部会话的。

## 四、【待决】三个决策

> 以下三点**人类尚未裁决**。实现前必须定，否则做出来也是错的。

### 【待决 1】「取走」在 DSH 侧怎么记？

| 方案 | 做法 | 代价 |
|---|---|---|
| **A** | `mailbox_pick` 时把 letter 标 `delivered` + `readAt` | 与「落盘即送达」的文件副作用不同（那是显式调用），但**是否算污染需人类确认** |
| **B** | MCP 完全不碰 `_letters.json`，自成一套账 | 发信方永远看到 `pushed`，信使持续催；要么接受，要么另留只读标记 |

人类说过「不要污染现有信箱」。**我的理解**：他否的是「文件落盘即改状态」这种副作用；MCP 是显式调用，语义不同。
**但这个解释不该由我替他下。**

### 【待决 2】MCP 的进程形态？

| 选项 | 形态 | 代价 |
|---|---|---|
| **(a)** | DSH 插件内暴露（stdio/SSE） | 最干净，但 DSH 是否允许插件挂 MCP server 待确认 |
| **(b)** | 独立进程读写 `external-outbox/` 目录 | 复用现状，但仍是文件轮询，没有「显式调用」的优势 |
| **(c)** | 独立进程直接调 `session-bridge/inbox` 队列 | 复用最多，但耦合最深 |

### 【待决 3】「取走即回执」如何与现有语义共存？

如果采纳 A：`mailbox_pick` 有没有权限改 `_letters.json`？
如果采纳 B：DSH 侧要不要一个**只读的**「已由 MCP 取走」标记，好让发信方别被信使一直催？

## 五、数据流草图（待决后确定细节）

```
【当前，无 MCP】
发信方 mail_send
   → 落盘 external-outbox/M-xxx-<ms>.json
   → 桥接轮询取走，移入 done/
   → ✗ 插件不知道对方取走了

【目标，有 MCP】
发信方 mail_send
   → 落盘（同现状，保留，作为兜底）
   → 外部客户端调 mailbox_pick
        → 返回 { mailId, type, from, body, evidence }
        → 【待决 1】是否标 delivered/readAt
   → 外部处理完，调 mailbox_reply({ mailId, summary })
        → 写回信封 + 【待决 1】是否置 acked
```

## 六、保留现状的理由

**现在的 `external-outbox/` 落盘机制不废。** 三个原因：

1. MCP 未上线前它是唯一通道
2. MCP 挂了它是兜底
3. 桥接已按它实现（`.bridge-seen.json` / `done/`），推翻成本高

MCP 是**增量能力**，不是替代。

## 七、不做的事

- 不动真会话路径（`sessionController.prompt`）
- 不动三道门控（背压/在途/唤醒门控）对真会话的语义
- 不在 MCP 里实现完整信箱状态机
- 不为外部角色造假 `sessionId`

## 八、验证计划（决策定了才能写）

至少覆盖：

1. 真会话发信仍走 `prompt`（回归：`mail-push-test` 169 条不得变红）
2. 外部角色连发三封都落盘（现有 `external-peer-test` 已覆盖）
3. `mailbox_pick` 返回内容与信封一致
4. `mailbox_reply` 后发信方能在 `mail_list` 看到状态变化（取决于【待决 1】）
5. 非 `noCliReason` 的 external 角色**拒绝**走 MCP（边界校验）

## 九、待人类裁决后才能动的部分

- 第四节的三个决策
- 第八节验证计划的第 4 条
- 进程形态确定后的启动方式与配置项

**在此之前，不改代码。**
