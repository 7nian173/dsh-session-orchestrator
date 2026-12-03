# MCP 信箱服务 · 设计骨架

> **状态：骨架 / 三个决策待人类裁决。**
> 三个核心决策已由人类裁定（2026-12-04）。还剩 `.bridge-seen.json` 的处理方式待确认（见第四节之二）。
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

## 四、三个决策（已由人类裁定，2026-12-04）

### 决策 1：`mailbox_pick` → **只加只读标记**

在 `_letters.json` 里加 `pickedAt`（ISO 时间戳）+ 可选 `pickedBy`（外部客户端标识）。

**不碰任何状态机字段**：

| 不改 | 后果 |
|---|---|
| `status` | 仍是 `pushed`/`delivered`，不假装已处理 |
| `deliveredAt` / `readAt` | 「已取」≠「已送达」，语义诚实 |
| 背压 `PAIR_OUTSTANDING` | **仍然挡着**，发信方要自己 `mail_ack` 才能解锁 |
| 催收 | 不受影响 |

**写进文档的硬规矩**：`pickedAt` 存在 ≠ 已结案。

### 决策 2：进程形态 → **独立进程读目录**

```
插件落盘 external-outbox/
    ├─ doubao-bridge.mjs（现有）  → CDP 投进豆包对话框
    └─ MCP 服务（新建）           → 对外提供 pick/reply 给任何外部 harness
```

**MCP 不替代桥接，桥接是 MCP 的一个消费者。**

### 决策 3：「取走即回执」不算污染

判据：**有没有人显式调用了动作？**

| 动作 | 算污染吗 |
|---|---|
| 文件落盘时自动标 `delivered` | ❌ 污染（无显式调用） |
| MCP `pick` 时标 `pickedAt` | ✅ 不算（显式调用） |
| 定时扫描自动推进状态 | ❌ 污染 |
| 人类手动 `mail_ack` | ✅ 不算 |

所以 MCP **可以**写 `_letters.json`（只加 `pickedAt`），但**仍然不许**在文件落盘这个动作里自动改状态。

---

## 四之二、一个必须先解决的冲突：`.bridge-seen.json` 格式

leader 建议改成对象：

```json
{ "M-20261204-0051-xxx.json": { "by": "doubao-bridge", "at": "..." } }
```

**但桥接现在的实现读不了对象**（`tools/doubao-bridge.mjs:47-50`）：

```js
function loadSeen() {
  const d = readJsonSafe(SEEN_FILE)
  return new Set(Array.isArray(d) ? d : [])   // ← 不是数组就当空集
}
```

**直接把格式改成对象，桥接会读到空集 → 把所有信重新投一遍。**

### 三个可选方案

| 方案 | 做法 | 代价 |
|---|---|---|
| **A** | 两个文件：桥接保留 `.bridge-seen.json`（数组），MCP 用 `.mcp-seen.json` | 零风险，但「谁取的」要看两个文件 |
| **B** | 统一成对象，同时改桥接（兼容数组/对象两种） | 一次改干净，但要动桥接 |
| **C** | 不改 seen，MCP 直接用 `_letters.json` 的 `pickedAt` 判重 | 最简洁，但依赖 `pickedAt` 写成功 |

**我倾向 C**：`pickedAt` 本来就是决策 1 要加的字段，用它判重不需要第二套机制。桥接继续用它自己的数组，互不干扰。
**但 C 有个前提**：MCP 必须能在 `_letters.json` 里找到对应的信（需要 `mailId` ↔ 文件名的映射，现在文件名就带 mailId，可行）。

### 我实测了方案 C 的前提，发现一个隐患

方案 C 说「用 `pickedAt` 判重，不引第二套机制」。前提是 **MCP 能从文件名定位到 `_letters.json` 的记录**。

**实测结果（`dsh-console` 工作区，33 封信 vs outbox 23 个文件）**：

```
能对上 14 个，对不上 9 个
```

原因分两类：
- **历史遗留**：`0002/0033/0036` 是我早前清理过、或在账本重写之前产生的
- **跨工作区**：`0070/0071` 是别的会话（`dsh-console`）写给豆包的任务信，**不在当前工作区的账本里**

**这暴露了方案 C 的真实限制**：一封信的 outbox 文件，不一定在本工作区的 `_letters.json` 里。

### 这对实现的影响

`mailbox_pick` 必须容忍「找不到对应记录」：

```
能对上记录  → 写 pickedAt，返回信
对不上记录  → 只返回信内容，pickedAt 写不了（降级，不报错）
```

**降级不能静默**：返回里要带 `pickedAtWritten: false` + 原因，否则调用方以为标记成功了。

### 修正后的倾向

| 方案 | 修正后的评价 |
|---|---|
| **A**（两个 seen 文件） | 最稳。不依赖账本，MCP 自己记自己取过什么 |
| **B**（统一对象格式 + 改桥接） | 可行但要动桥接，且同样解决不了「跨工作区账本」问题 |
| **C**（用 `pickedAt` 判重） | **降级为「尽力而为」**：账本里有就写，没有就只返回 |

**我改倾向 A** —— 理由就是上面这个实测：账本覆盖不全，靠它判重会在跨工作区时漏。

**【需要 leader / 人类确认选哪个】** —— 我没有擅自决定，因为这条会改到别人正在用的桥接。

## 五、数据流草图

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
        → 写 pickedAt（不改 status / deliveredAt / readAt）
   → 外部处理完，调 mailbox_reply({ mailId, summary })
        → 写回信封（不置 acked，结案仍要 mail_ack）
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
4. `mailbox_reply` 后发信方能在 `mail_list` 看到 `pickedAt`，但 status 不变
5. 非 `noCliReason` 的 external 角色**拒绝**走 MCP（边界校验）
6. **`pickedAt` 写入后，`status`/`deliveredAt`/`readAt` 一个都不变**
7. **`pickedAt` 存在时背压仍然生效**（发第二封仍被 `PAIR_OUTSTANDING` 挡）

## 九、剩余待确认

三个决策已定。**只剩一个**：

- **`.bridge-seen.json` 的处理方式（第四节之二 A/B/C）**

这一条涉及改动别人正在用的桥接，我不擅自决定。其余部分可以开工。
