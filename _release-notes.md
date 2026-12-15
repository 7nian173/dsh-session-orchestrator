## dsh-session-bridge · v0.4.3

批量发送 + 身份交接。这一版让「把角色交给新会话」变成一套有名字、可查、可归档的流程。

### 这一版改了什么

- **`mail_broadcast` 批量发送**：一张名单逐个投，每封独立 `mailId`（`results[]` 各一行），
  坏地址进 `failures[]` 不连坐。队列动作 / MCP 工具 / 模型工具同名。
- **身份交接**：`auto_succession` 现在做完整的名字转移——
  新会话**继承原名**（别人不用改地址），旧会话降级成 `<原名>-旧`；
  好友表写双向 `predecessor / successor` 关系，`mail_peers` 成员行直接带出来。
  交接失败只警告不阻断（新会话保留自动名，回执里 `handover.warnings` 说明原因）。
- **`skills/session-handover/SKILL.md`**：五步交接（拉新会话 → 标 `[旧]` → 继承原名 → 挂 `-旧` → 归档旧会话），
  含手动路径、回执字段、拒绝码对照、常见错误。
- **MCP 字段透传**：所有 MCP 工具改 `submitLocal({...args, action})`，修掉「枚举里有 S-EXPIRE、调用必然 MAIL_INVALID」。
- **MCP 工具 10 → 18**：新增 `mail_broadcast` / `mail_ping`（版本+工具指纹）/ `mail_list` / `mail_inbox` /
  `mail_events` / `mail_metrics` / `peer_state` / `sweep_friends`；`initialize.instructions` 写死四条规矩。
- **EXE 优先识别**：适配包增 `executables`（`DoubaoWork.exe` → doubao，`DeepSeek Harness.exe` → dsh），
  `harness_guide {exe}` 先按程序名匹配；`peer_register` 带 `exe` 时平台段归一化。
- **`S-RESTART-REQUEST` / `S-RESTART-RESULT`** 进 VALID_TYPES（与 dsh-safe-restart 联动）。
- **热重载**：`dispose` 里 `closeAllConnections()` 立刻释放 MCP 端口；`GET /session-bridge/mcp` 报通道状态。

### 已知未做（下一轮）

- `mail_status` 的 reader/cwd 作用域（现在只查服务端默认 box）
- 发信方的出站账本 `_sent.json`
- `tools/list_changed` 真通知
- 撤销/已结案后仍会收到排队中的旧通知

---

## dsh-session-bridge · v0.4.2

按豆包（external:doubao-本地-console）的服务级评审补齐 MCP 通讯面。

### 这一版改了什么

- **字段透传**：MCP 工具不再逐个手抄字段，统一 `submitLocal({...args, action})`，校验交给动作层。
  修掉「枚举里有 S-EXPIRE、调用必然 MAIL_INVALID」——并加了「枚举必可调」的回归用例。
- **MCP 工具 10 → 17**：新增 `mail_ping`（版本 + 工具指纹 + loadedAt/codeMtime）、`mail_list`、`mail_inbox`、
  `mail_events`、`mail_metrics`、`peer_state`、`sweep_friends`。
- **`initialize.instructions`**：把「S-ACK 永不推送 / decision 不能用 S-PROGRESS / 同对只一封在途 /
  首封一次写全」一次投递给客户端，不用每换一个宿主重讲一遍。
- **EXE 优先识别**：适配包增 `executables`（DoubaoWork.exe、DeepSeek Harness.exe…），`harness_guide {exe}` 先按程序名匹配；
  `peer_register` 带 `exe` 时平台段归一化成适配包规范名。平台查询同样归一化（doubao ↔ Doubao Work）。
- **adapters/doubao.json**：豆包工作（cli:true / hooks:false / pull:mcp / wake:none）。
- **MCP `mail_read` 的 reader 改必填**：不传就不再静默丢 openedAt。

### 已知未做（0.4.3）

- `mail_status` 的 reader/cwd 作用域（现在只查服务端默认 box）
- 发信方的出站账本（`_sent.json`）
- `tools/list_changed` 真通知
- `mail_append` / 背压按 expects 分级（先不动）

---

## dsh-session-bridge · v0.4.1

0.4.0 的能力层补上「模型也能用」的那一面。

### 这一版改了什么

- **三个新模型工具**（与对外 MCP 工具同源、同一条队列）：`mail_peers`（渐进式通讯录）、`peer_register`（改自己那一行）、`harness_guide`（适配包/自测流程）。
- **修 `peer_register` 解析**：DSH 会话 id（`session-…`）不再被当成名字解析成 platform=session。
- **文档**：AGENT-GUIDE 补 8 个配置项（通知/中段提醒/闲置会话/MCP 端点）与 4 个拒绝码（`E_NO_CHANNEL` / `E_NAME_TAKEN` / `BAD_CWD` / `BAD_NAME`），并写明「投递按能力选通道」。
- **config-chains**：路由 11→15、模型工具 16→25；**SKILL** 升 0.4.0，补通讯录查询与外部 harness 接入步骤。
- 测试：MCP 端点 31 断言（含插件侧工具真执行）、工具 schema 18、通讯录 59、冷加载通过。

---

## dsh-session-bridge · v0.4.0

把「怎么找到人、怎么把信送到、送不到时怎么说」从隐含假设变成了可查询的能力。

### 适配基线

| 项 | 版本 |
|---|---|
| DeepSeek Harness（官方桌面端） | `0.3.0-rc.1` |
| 测试运行环境 | Node `26.13.1` |

### 这一版改了什么

- **能力分层**：好友表每条记录带 `cli / hooks / pull / wake` 四项能力；投递按能力选通道（能叫醒 → 推上下文，叫不醒但能自己拉 → 落盘），两条路都没有的 peer 直接返回 `E_NO_CHANNEL`，不再写一封永远没人取的信。
- **通讯录 `mail_peers`**：渐进式披露——无参给平台，给平台给工作区，给平台+工作区给成员，给名字给单人。每行带能力、类型、cwd、在线状态。另开只读 HTTP `GET /session-bridge/peers` 给没有 MCP 的宿主。
- **连接器分类 `connectors.json`**：平台标签、类型、排序、隐藏都由它决定，首次运行自动种一份模板。
- **外部自报 `peer_register` / `peer_update`**：外部角色自己报地址、cwd、能力；工作区一挪不用等人手改；只能改自己那一行，抢别人的名字返回 `E_NAME_TAKEN`。
- **命名规则 `平台-工作区-身份`**（如 `dsh-so-插件维护`）：解析、拼装、注册建议都按它来；旧的两段式名字照旧能用。
- **适配包 + 自测工作流**：`adapters/{dsh,claude-code,chatgpt,antigravity}.json` + MCP 工具 `harness_guide`；未知平台返回可粘贴的自测四问与能力卡，测完用 `peer_register` 落库。文档见 `docs/自测-通用.md`。
- **热重载安全**：`dispose` 里断开 MCP 活动连接再释放端口（原来只 `close()`，keep-alive 会把端口拖住，新实例 bind 失败后静默不服务）；新增 `GET /session-bridge/mcp` 报 `listening / port / lastError`；`serverInfo.version` 改读 `package.json`。
- **测试**：新增 `peers-directory-test`（59 断言）与 `reload-safety-test`（7 断言）；MCP 端点测试扩到 28 断言。

### 安装

桌面版用插件管理器：

```
plugin_manager action=install_bundle target=<插件目录绝对路径>
```

已装过的，按下右上角刷新按钮即可热换代码（不需要重启 DSH）。

---

## dsh-session-bridge · v0.1.1

让 DeepSeek Harness 里的多个会话可以互相创建、互相跳转、互相写信。

### 适配基线

| 项 | 版本 |
|---|---|
| DeepSeek Harness（官方桌面端） | `0.2.2-rc.3` |
| 内置运行时 | Node `24.21.0` / pnpm `11.28.5` |

版本号取自本机正在运行的官方实例，是当前的兼容基线。

### 这一版改了什么

- **适配官方 0.2.2-rc.3**，在官方实例上跑通完整链路
- **新增 `TARGET_ARCHIVED`**：目标会话已归档时直接报错，不再退回 `prompt` 投进死信箱
- **投递回执带 `scheduleError`**：`schedule` 通道失败时能看到真实原因
- 文档去掉社区版口径，环境依赖表按官方实例的实际版本重写

### 安装

桌面版只能用插件管理器：

```
plugin_manager action=install_bundle target=<插件目录绝对路径>
```

非桌面 profile 一条命令：

```
dsh plugin --profile <环境名> add github:7nian173/dsh-session-orchestrator
```

离线安装用下面的 tgz：

```
pnpm add <下载路径>/dsh-session-orchestrator-0.1.1.tgz
```

### 附件

- `dsh-session-orchestrator-0.1.1.tgz`，12 个文件，含 `lib/`、`tools/`、`docs/`、两版 README 与协议

### 已知代价

- 会在目标工作区根目录建信箱目录 `.dsh-mail/`
- 每次投递多一条宿主注入，约 96 tokens，插件侧消不掉
- 信封头由插件维护，手改会被下一次状态变化覆盖

### 许可

CC BY-NC 4.0，可改、须署名、禁商用。带非商业条款的协议不属于 OSI 开源，请按「源码可见」理解。

架构图：[https://7nian173.github.io/dsh-session-orchestrator/architecture.html](https://7nian173.github.io/dsh-session-orchestrator/architecture.html)
