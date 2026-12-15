---
name: session-handover
description: "把当前角色交接给新会话时的操作说明——怎么拉新会话、怎么把自己标题标成 [旧]、怎么让新会话归档旧会话、前任身份名怎么留。上下文将满、任务换阶段、或人类说「交接/换会话/轮替」时读它。"
version: "0.4.3"
license: CC-BY-NC-4.0
metadata:
  hermes:
    tags: [session, handover, succession, orchestration]
---

# 角色交接（自动交接）· 操作说明

这份文档只讲一件事：**把自己这一摊交给一个新会话，并且不留断点。**

不涉及插件实现。照着做即可。

---

## 0 先判断：该不该交接

| 情况 | 动作 |
|---|---|
| 上下文将满（30 万 tokens 以上）、或一个阶段已收口 | ✅ 交接 |
| 任务换阶段（研究→实现→评审），需要不同预设 | ✅ 交接（用 `session_handoff` 指定新预设） |
| 一次性小活，干完就完 | ❌ 用 `subagent`，不要建会话 |
| 人类只是让你「开个助手看看」 | ❌ 先问一句：以后还要找得到它吗？ |

**判据**：新会话需要被名字寻址、能收信、跨回合继续活着——三条有一条才交接。
反方向的坑：**子代理不能当交接对象**，它没有独立身份，`auto_succession` 在它身上必失败。

---

## 1 交接前：先写交接书（不写就别交）

交接的本质不是「换个窗口」，是**新会话不依赖旧会话的记忆**。所以先落一份：

```
_reports/交接-YYYY-MM-DD-<主题>.md
```

至少四段：**现在做到哪 / 下一步是什么 / 有哪些未决 / 关键路径与命令**。
然后在 `CURRENT_STATUS.md` 顶部指路。**没有交接书的交接 = 把成本转移给下一轮。**

---

## 2 拉取新会话

### 主路径：`auto_succession`（推荐，一步做完）

```
auto_succession
```

无参数，它会：

1. 用**当前会话的预设**、在**同一工作区**建一个新会话；
2. 把定时任务迁到新会话（不迁就静默失效——日/周总结这么丢过）；
3. 双方自动注册成好友，并建一条专用通道；
4. 做身份交接（见 §4）；
5. 给自己的标题加 `[旧] ` 前缀；
6. 给新会话发一条「接手提示」，让它稍后归档你。

**前提：两个设置必须同时开**，否则返回 `AUTO_SUCCESSION_DISABLED`：

- 设置 → 会话编排 → 高级「自动交接」`autoSuccession`
- 设置 → 会话编排 → 安全「允许 Agent 通过本插件新建会话」`allowAgentCreateSession`

缺一个都别硬试，直接请人类打开（报错里会写明当前是哪一项没开）。

### 变体：`session_handoff`（换预设）

下一阶段要用**不同预设**（例如研究→评审）时用它：

```
session_handoff { source: <当前会话 id>, preset: <新预设 id> }
```

它只建会话，**不做** `[旧]` 标记与身份交接——后面 §3 / §4 要自己补。

### 人类手动开的会话

同样可行，但**没有任何自动接线**：你要自己 `session_register_name`、自己标 `[旧]`、自己把身份给过去。

---

## 3 给自己标 `[旧]`

`auto_succession` 会自动做；手动路径要自己来。

- 标题改成 `[旧] ` + 原标题（例如 `[旧] 会话编排插件维护`）。
- **这是归档的通行证**：`archive_session` 只接受标题以 `[旧]` 开头的会话，或自动交接配对里的旧会话。
- 标完**不要自己归档自己**——`archive_session` 会返回 `CANNOT_ARCHIVE_SELF`，而且你正在自己这一轮里跑，就地归档会把回合掐断。

手动改标题目前没有独立工具；走 `auto_succession`，或请人类在左栏改名。

---

## 4 身份交接：前任身份名怎么留

**名字是别人寻址用的地址。** 如果新会话另起一个自动名（`dsh-so-插件维护-2`），所有既有引用都还指着即将归档的旧会话——交接到最后谁也没接手。

所以规则是：

| 谁 | 注册名 | 说明 |
|---|---|---|
| 新会话 | **继承原名**（如 `dsh-so-插件维护`） | 别人不用改地址，继续发信就到你 |
| 旧会话 | `<原名>-旧`（如 `dsh-so-插件维护-旧`） | 仍可寻址、仍可查，但一眼看得出是前任 |

`auto_succession` 会自动做这两步，并在好友表里写双向关系：

```json
"dsh-so-插件维护":    { "successor": true,   "predecessorSessionId": "session-旧", "predecessorName": "dsh-so-插件维护-旧" }
"dsh-so-插件维护-旧": { "predecessor": true, "successorSessionId": "session-新", "successorName": "dsh-so-插件维护" }
```

查前任：`mail_peers { name: "dsh-so-插件维护-旧" }` → 行里带 `predecessor: true` 与 `successorName`。

### 手动路径怎么留前任名

```
1. session_register_name { name: "<原名>-旧" }     ← 旧会话先降级
2. 新会话 session_register_name { name: "<原名>" }  ← 新会话接管原名
```

顺序不能反：先让旧的让开，新的才拿得到（一个名字只能有一个持有者，抢会失败）。

名字规则：`<平台>-<工作区>-<身份>`，1–32 字符，字母/数字/下划线/连字符/汉字。`-旧` 会挤占长度，原名太长时插件会截断头部保留 `-旧`。

---

## 5 让新会话归档旧会话

旧会话此刻还在跑，**不能自己归档自己**。归档权交给接手的那个。

`auto_succession` 会给新会话推一条接手提示，里面直接给了可执行的两行：

```
archive_session
  sessionId = <旧会话 id>
  reason    = 交接完成，旧会话已经交给 <新会话名>
```

新会话该做的：**等旧会话这一轮跑完**（别在它还在输出时归档），再执行上面那条。
成功后：

- 旧会话的注册名（含 `-旧`）立刻从好友表消失，名字释放；
- 留痕写到 `<调用方工作区>/_施工记录/会话交替/归档-<时间戳>.md`；
- 返回 `{ ok, sessionId, nameFreed, stopActivity, relation, auditPath, authorization }`。

**拒绝码**（照原因处理，不要重试）：

| 码 | 意思 | 怎么办 |
|---|---|---|
| `CANNOT_ARCHIVE_SELF` | 想归档自己 | 交给接手的会话做 |
| `TARGET_NOT_MARKED_RETIRED` | 目标既没有 `[旧]` 标题，也不是交接配对里的旧会话 | 先标 `[旧]`，或确认调用方就是接手的那个新会话 |
| `ALREADY_ARCHIVED` | 已经归档过 | 不用再管 |
| `CROSS_WORKSPACE_DENIED` | 目标在别的无关工作区 | 需 `allowCrossWorkspace:true` 且设置里也开「跨工作区放行」 |
| `TARGET_NOT_FOUND` | 会话不存在 | 核对 id |

---

## 6 `auto_succession` 的回执怎么看

```json
{
  "ok": true,
  "newSessionId": "session-新",
  "newName": "dsh-so-插件维护",        // 接手后的名字（= 继承的原名）
  "autoName": "dsh-so-插件维护-2",     // 自动生成名，仅在交接失败时才是最终名
  "oldSessionId": "session-旧",
  "oldName": "dsh-so-插件维护",        // 交接前旧会话的名字
  "retiredName": "dsh-so-插件维护-旧", // 旧会话降级后的名字
  "handover": { "ok": true, "inherited": "...", "retired": "...", "warnings": [] },
  "oldTitleMarked": true,
  "newTitleRenamed": true,
  "archive": "deferred-to-successor",
  "schedules": { "ok": true, "migrated": 2, "ids": [], "failed": [] },
  "workspace": "...",
  "preset": "..."
}
```

- `handover.ok === false` → 身份没交接成功，看 `handover.warnings`（常见：`-旧` 名字被占）。这时新会话仍是 `autoName`，要手动补 §4。
- `schedules.failed` 非空 → 那些定时任务没迁过来，**必须手动重建**，否则会静默失效。
- `archive: "deferred-to-successor"` → 归档还没做，等新会话执行 §5。

---

## 7 交接之后：旧会话该做什么

1. **不要再接新活**。你的身份已经交出去了。
2. 把这一轮做完（收尾提交、落盘），别开新话题。
3. 等新会话归档你。归档后你会从好友表和左栏退役。
4. 如果人类还想找你，`<原名>-旧` 仍可寻址——直到归档。

---

## 8 常见错误

| 现象 | 原因 |
|---|---|
| `AUTO_SUCCESSION_DISABLED` | 两个设置没同时开，报错里写明哪一项 |
| 新会话名字是 `xxx-2` | 身份交接没成功（`-旧` 被占 / 原名非法），看 `handover.warnings` |
| 新会话收不到信 | 它还没 `session_register_name`，或旧名还挂在旧会话上 |
| 归档被拒 `TARGET_NOT_MARKED_RETIRED` | 标题没有 `[旧]`，且不是交接配对里的旧会话 |
| 定时任务不再触发 | `schedules.failed` 有内容，需要手动重建 |
| 交接后两边都能收到同一封信 | 名字没真正转移：旧会话还持有原名，查 `mail_peers` 确认 |

---

## 9 一句话总结

> **交接 = 建新会话 + 自己标 `[旧]` + 新会话接管原名 + 旧会话挂 `-旧` + 新会话归档旧的。**
> 这五步 `auto_succession` 一次做完前四步、并把第五步交给新会话；手动路径就按 §3 / §4 / §5 逐条补。
