# claude-multi-agent

让 Claude Code 当主控，按任务自动把活派给 **Codex CLI**（ChatGPT 订阅）和 **Antigravity CLI**（Gemini 订阅），模型和思考档位按难度与各家剩余额度自动选择，并且自动跟上新一代模型。附带一个额度看板和 Windows 托盘图标，能同时看到 Claude、Codex、Gemini 的剩余额度和重置时间。

*Let Claude Code orchestrate: it delegates coding, review, research and media understanding to Codex CLI and Antigravity (Gemini) CLI, picks model + reasoning effort by task difficulty and remaining subscription quota, tracks new model generations automatically, and ships a quota dashboard with a Windows tray icon.*

> 目前主要在 Windows 上开发和使用。路由脚本本身是跨平台的 Node，托盘程序只支持 Windows。

## 能做什么

- **一个入口派活**：`node delegate.mjs run --kind code --tier deep --task "…"`，回执是 JSON（用的哪个模型、哪个档位、为什么这样路由、结果）。
- **模型不写死**：`routes.json` 只写模型"家族"（如 Codex 的 astra，Gemini 的 hydrogen / neon），脚本每小时从 `codex debug models` 和 `agy models` 读目录，取每个家族的最高版本。出了新版本自动换上；出了新家族，`status` 会在 `unmapped_families` 里提醒。
- **按难度分五档**：quick / standard / deep / hard / max，每档对应"家族 + 思考强度"。
- **按额度均衡**：每家按周额度判定四种状态，自动升降档或换人：

  | 状态 | 条件 | 自动做什么 |
  |---|---|---|
  | burn | 离重置 ≤36 小时，且剩余比匀速所需多 20 个点 | 升一档、同类任务优先派它 |
  | normal | 其他 | 照常 |
  | save | 剩余不到匀速所需的 60% | 降一档、能换人就换 |
  | blocked | 周额度 <8% 或 5 小时额度 <15% | 跳过，除非能力上非它不可 |

  阈值都在 `routes.json` 的 `quota` 里。`node delegate.mjs selftest` 用假数据演示判定。
- **冲刺期限**：要在某个时间点前把某家额度用完（比如手上有张重置卡快过期，想先用光本周额度再用卡），在 `routes.json` 的 `deadlines` 里加一条：
  ```json
  "deadlines": [{ "agent": "codex", "until": "2026-12-31T06:00:00+08:00", "reason": "重置卡月底过期" }]
  ```
  期限内这一家强制按 burn 处理：升一档、排到候选第一位，亲和度里原本没有它的种类（如翻译、长文档）也会派给它，周额度见底也不拦，5 小时下限照旧防撞墙。`status` 和看板会显示"冲刺"、截止时间和平均每小时要用掉多少。过了期限自动失效；提前用掉重置卡的话记得删掉这一条，否则会接着猛用刚恢复的额度。
- **Fast 模式**：Codex 默认加 `service_tier="priority"`（Fast，约 2 倍速，额度按 2 倍扣），只有 save（省额度）和 blocked 时关掉用标准速度（`routes.json` 的 `codex.service_tier` 可改）。订阅账号不支持 `flex`。burn 时即使指定 `--agent codex` 也会升一档。
- **交付前复核（Stop 钩子）**：`hooks/delegate-stop.mjs` 在一轮结束时检查：做了 6 次以上成功的工具调用、有文件产出或改动、却一次都没委派，就拦一次，让 Claude 判断要不要先派另一个模型复核，或在回复里说明为什么不派。“委派过”以证据为准：`delegate.mjs run` 开跑时往 `state/started.jsonl` 记一笔（带 Claude 会话 id），钩子只认本会话本轮的记录；命令里仅提到 `delegate.mjs run` 不算。只拦一次，不会死循环。配置见 `claude/settings.hooks.example.json` 的 `Stop`。
- **Codex 全用 Astra（2026-12-12 起）**：五档依次为 astra low / medium / high / xhigh / max，sol 移进 excluded。6.3 Astra 订阅内可用量约为 6.2 Astra 的 3 倍、能力更强。persistent（长任务持续推进模式）不进自动路由，用 `--effort persistent` 手动选，默认 4 小时超时。
- **新模型**：同家族新版本（如 sol 6.2→6.3、hydrogen 4→5）由脚本每小时读 CLI 目录自动切换，即将下线的版本自动跳过。冒出 routes.json 没写的新家族不会自动启用，钩子会提醒一次（记在 `state/families-seen.json`），由 Claude 告诉用户再决定加进 families 还是 excluded。
- **手动指定家族**：`--agent gemini --family carbon --tier hard` 这类写法跳过自动选家族，仍用该家族最新版本、思考档位按 tier 取最接近的；可以用 excluded 里的家族。Gemini 4 Carbon 是深度推理/验证型，比 Neon 慢、Pro 额度约耗 3 倍，综合和编码不如 Neon XHigh，所以不进自动路由；跨系统根因调查、复杂架构复核、长材料多层关系核对时手动用它。
- **Gemini 网络抖动**：遇到 EOF、连接重置、Eligibility check failed、502/503/504 这类瞬时错误自动重试两次（间隔 15s、45s）；失败原因写进 `state/runs.jsonl`。
- **能力约束优先**：要改文件（`--write`）一律走 Codex；带视频/音频一律走 Gemini；不会因为额度把活硬塞给做不了的一方。
- **前端与视觉混合分工（2026-12-12 起）**：`--kind frontend`（别名 ui、motion）照既定设计写页面、组件、动效，默认派 Codex，最低 hard 档（Astra xhigh，`--effort` 也压不下去），默认超时 30 分钟；重要页面建议 Claude 与 Astra 各出一版、截图匿名比较择优。`design|visual|art`（品牌方向、海报、PPT 版式、图表样式、生图构图）由 Claude 主导，`--agent auto` 会被拒绝，显式 `--agent codex|gemini|both` 可出备选稿。这是作者基于公开评测的偏好，不需要可以改 `routes.json` 的 `claude_only`、`kind_min_tier`。
- **音频与视频**：视频和 `--review-video` 只走 Gemini（指定 Codex 或加 `--write` 报错，`--agent both` 收敛为 Gemini 单路）。纯 `--audio` 两家都能听：派 Codex 时脚本把音频绝对路径写进简报，没给 `--cwd` 就用音频所在目录，Codex 用 exec 工具读文件后原生收听（`routes.json` 的 `codex.audio_families` 限定已验证的家族）。`--agent both` 会先检查两路，任何一路不合法就一路都不启动。
- **派活提醒钩子**：Claude 在长任务里容易一路自己干到底。`hooks/delegate-nudge.mjs` 挂在 Claude Code 的 PostToolUse 上，同一会话连续 40 次工具调用没委派就提醒一次。
- **额度看板**：本机网页 http://127.0.0.1:7788 + Windows 托盘图标（三根竖条 = 三家剩余额度，低于 30% 变黄、低于 15% 变红），另有最近委派记录。

## 依赖

- Node.js 18+
- [Codex CLI](https://github.com/openai/codex)（`npm i -g @openai/codex`，已登录 ChatGPT 账号）
- Antigravity CLI `agy`（已登录 Google 账号）
- Python 3.10+；审片功能另需 `ffmpeg`/`ffprobe` 和 Pillow
- Claude Code（桌面版或 CLI）
- 托盘程序：Windows 自带的 .NET Framework 4.x（用其中的 `csc.exe` 编译，不用另装）

## 安装

1. 克隆到任意目录，下文称 `<MA_HOME>`：
   ```
   git clone https://github.com/bigSuai/claude-multi-agent.git
   ```
2. 按需设置环境变量（都有缺省值，能在 PATH 上找到的可以不设）：

   | 变量 | 作用 | 缺省 |
   |---|---|---|
   | `MA_PYTHON` | 跑 Gemini 桥接脚本的 Python | Windows `python`，其他 `python3` |
   | `MA_TMP` | 临时目录 | Node 使用系统临时目录下的 `claude-multi-agent`，Python 使用系统临时目录 |
   | `MA_CODEX_JS` | Codex CLI 的 `codex.js` | 先找 `%APPDATA%/npm/node_modules/@openai/codex/bin/codex.js`，再找 PATH 上的 `codex`（Windows 为 `codex.cmd`） |
   | `AGY_CLI` | Antigravity CLI 可执行文件 | PATH 上的 `agy` |
   | `MA_AGY_PROFILE` | agy 运行时用的隔离配置目录 | `~/.cache/claude-multi-agent/agy-profile` |
   | `MA_MEDIA_BIN` | 查找 ffmpeg/ffprobe 时优先搜索的目录（可选） | PATH |
   | `MA_NODE` | 托盘程序启动看板服务用的 node | PATH 上的 `node.exe` |

3. 检查能不能读到两边的模型和额度：
   ```
   node "<MA_HOME>/delegate.mjs" status --fresh
   ```
4. 接入 Claude Code：
   - 把 `claude/skills/multi-agent/` 复制到 `~/.claude/skills/`，按当前系统的路径格式替换里面的 `<MA_HOME>` 路径。
   - 把 `claude/CLAUDE.md.snippet` 的内容加进 `~/.claude/CLAUDE.md`，替换其中的 `<MA_HOME>` 路径。
   - 把 `claude/settings.hooks.example.json` 里的钩子合并进 `~/.claude/settings.json`，并把 `<MA_HOME>` 换成实际路径。JSON 里在 Windows 也可以用正斜杠。新开的会话才会加载。
5. 看板（可选，Windows）：运行 `dashboard/tray/build.cmd` 编译托盘程序，然后双击 `dashboard/open-dashboard.cmd`。托盘右键菜单可以勾"开机自动启动"。

## 用法

```
node delegate.mjs run --kind <种类> --tier <档位> [--agent auto|codex|gemini|both]
                      (--task "…" | --task-file F) [--cwd 项目目录] [--write]
                      [--image P] [--video P] [--audio P] [--text-file P] [--review-video P] [--timeout 秒]
node delegate.mjs status [--fresh]     # 当前各档位会用的模型 + 两边额度状态
node delegate.mjs quota                # 三家额度 + 最近委派（看板用的数据）
node delegate.mjs selftest             # 用假数据演示额度判定和路由
```

种类（kind）和默认去向：

| kind | 默认 | 说明 |
|---|---|---|
| code / debug / test | Codex | 真改文件加 `--write`，在 `--cwd` 里 workspace-write 沙箱运行 |
| review / plan | Codex 或 Gemini | 重要改动可用 `--agent both` 交叉评审 |
| research / longdoc / write / translate | Gemini | 长上下文、成稿、翻译摘要 |
| media | Gemini | 视频、音频理解；`--review-video` 逐窗口审片 |
| vision | Gemini 或 Codex | 看懂图片内容 |

Gemini 通道是只读的，在隔离的空目录里运行，看不到 `--cwd`，要它读的文件用 `--text-file` 传入。

## Claude 的额度怎么来

Codex 的额度从它自己的会话记录（`~/.codex/sessions`）里读，Gemini 的从 `agy usage` 读，看板都能自己取。Claude 的套餐额度没有本机文件可读：Claude Code 桌面版只通过它内置的 `get_usage` 工具提供，状态栏脚本在桌面版里也不会运行。所以由 Claude 会话写入：

```
node delegate.mjs claude-save --json '<get_usage 返回的 plan 对象>'
```

派活提醒钩子会在读数超过 30 分钟时，请正在干活的那个 Claude 会话顺手刷新一次（全局节流，30 分钟最多一次）。用终端版 Claude Code 的话，可以改用 statusLine 脚本读 stdin 里的 `rate_limits` 写入同一个文件。

## 目录

```
delegate.mjs            路由入口（Node 内置模块，无第三方依赖）
routes.json             模型家族、档位、种类亲和度、额度阈值
gemini/                 Antigravity CLI 调用：bridge.py 给路由用，delegate.py 负责只读调用和附件，video_review.py 负责审片
hooks/delegate-nudge.mjs  Claude Code 钩子：派活提醒 + Claude 额度刷新提醒
dashboard/              额度看板（server.mjs + index.html）和 Windows 托盘程序源码
claude/                 Claude Code 技能、全局规则片段、钩子配置示例
state/                  运行时缓存和委派日志（不进仓库）
```

## 参考过的项目

- [TuYv/claude-delegate](https://github.com/TuYv/claude-delegate)：用单个技能文件让 Claude 把任务交给本地 CLI
- [AIWander/manager](https://github.com/AIWander/manager)：按任务形态选 agent
- [lleontor705/cli-orchestrator-mcp](https://github.com/lleontor705/cli-orchestrator-mcp)：子进程调 CLI、失败回退
- [CSZHK/mco-plus](https://github.com/CSZHK/mco-plus)：多家并行再汇总

## License

MIT
