# claude-multi-agent

让 Claude Code 当主控，按任务自动把活派给 **Codex CLI**（ChatGPT 订阅）和 **Antigravity CLI**（Gemini 订阅），模型和思考档位按难度与各家剩余额度自动选择，并且自动跟上新一代模型。附带一个额度看板和 Windows 托盘图标，能同时看到 Claude、Codex、Gemini 的剩余额度和重置时间。

*Let Claude Code orchestrate: it delegates coding, review, research and media understanding to Codex CLI and Antigravity (Gemini) CLI, picks model + reasoning effort by task difficulty and remaining subscription quota, tracks new model generations automatically, and ships a quota dashboard with a Windows tray icon.*

> 目前主要在 Windows 上开发和使用。路由脚本本身是跨平台的 Node，托盘程序只支持 Windows。

## 能做什么

- **一个入口派活**：`node delegate.mjs run --kind code --tier deep --task "…"`，回执是 JSON（用的哪个模型、哪个档位、为什么这样路由、结果）。
- **模型不写死**：`routes.json` 只写模型"家族"（如 Codex 的 astra，Gemini 的 helium / hydrogen / neon），脚本每小时从 `codex debug models` 和 `agy models` 读目录，取每个家族的最高版本，型号里没有版本号的（如 `gemini-helium-high`）也认得。一个角色可以列多个家族，靠前的优先，缺少所需档位时用后面的顶上，不降思考档位（Gemini 日常档是 helium 优先、hydrogen 备用）。出了新版本自动换上；出了新家族，`status` 会在 `unmapped_families` 里提醒。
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
- **交付前复核（Stop 钩子）**：`hooks/delegate-stop.mjs` 在一轮结束时检查：做了 6 次以上成功的工具调用、产出了重要成果、却一次都没委派，就拦一次。重要成果指：发给用户或发布的文件、Office/PDF 文档、git 提交推送、规则与配置文件，或改动 ≥3 个文件、≥3000 字符；临时目录不算。拦下后让 Claude 判断要不要先派另一个模型复核，或在回复里说明为什么不派。“委派过”以证据为准：`delegate.mjs run` 开跑时往 `state/started.jsonl` 记一笔（带 Claude 会话 id），钩子只认本会话本轮的记录；命令里仅提到 `delegate.mjs run` 不算。只拦一次，不会死循环。配置见 `claude/settings.hooks.example.json` 的 `Stop`。
- **Codex 全用 Astra（2026-12-12 起）**：五档依次为 astra low / medium / high / xhigh / max，sol 移进 excluded。6.3 Astra 订阅内可用量约为 6.2 Astra 的 3 倍、能力更强。persistent（长任务持续推进模式）不进自动路由，用 `--effort persistent` 手动选，默认 4 小时超时。
- **新模型**：同家族新版本（如 astra 6.3→6.4）由脚本每小时读 CLI 目录自动切换，即将下线的版本自动跳过。冒出 routes.json 没写的新家族不会自动启用，连同脚本认不出命名格式的型号，钩子会提醒一次（记在 `state/families-seen.json`），由 Claude 告诉用户再决定加进 families 还是 excluded。
- **手动指定家族**：`--agent gemini --family carbon --tier hard` 这类写法跳过自动选家族，仍用该家族最新版本、思考档位按 tier 取最接近的；可以用 excluded 里的家族。Gemini 4 Carbon 是深度推理/验证型，比 Neon 慢、Pro 额度约耗 3 倍，综合和编码不如 Neon XHigh，所以不进自动路由；跨系统根因调查、复杂架构复核、长材料多层关系核对时手动用它。
- **Gemini 网络抖动**：遇到 EOF、连接重置、代理连不上、Eligibility check failed、502/503/504 这类瞬时错误自动重试两次（间隔 15s、45s），额度、登录、权限类错误不重试；失败原因写进 `state/runs.jsonl`。
- **能力约束优先**　视频任务保持只读，写入单独交给 Codex。音频及视频按当前客户端工具和授权选择。
- **前端与视觉混合分工**：`--kind frontend`（别名 ui）照既定设计写页面、组件、常规动效，默认派 Codex，最低 hard 档（Astra xhigh，`--effort` 也压不下去），默认超时 30 分钟；重要页面建议 Claude 与 Astra 各出一版，截图对比后由人来定，模型匿名打分只作参考。`design|visual|art`（品牌方向、海报、PPT 版式、图表样式、生图构图）由 Claude 主导，`--agent auto` 会被拒绝，显式 `--agent codex|gemini|both` 可出备选稿。
- **创意类代码视觉（2026-12-22 起）**：`--kind motion`（别名 film、3d）指代码短片、创意动效、没定样子的 3D 场景，由 Claude 主做，auto 下拒绝，显式指定 agent 可出备选稿，最低 hard 档。`status` 的 `claude.mode` 为 offload 时，auto 自动转成 frontend 派给 Codex，方向和验收仍归 Claude；Claude 没有读数或读数超过 1 小时按拿不准处理，不自动转。以上两条是作者的偏好（公开评测加一次小样本实际对比），不需要可以改 `routes.json` 的 `claude_only`、`kind_alias`、`kind_min_tier`。
- **Claude 余量线**：`status` 的 `claude` 字段给出 normal / offload / stale / unknown。5 小时额度低于 30%（`quota.claude_five_hour_floor`）或周额度偏紧时为 offload，提示把能派的都派出去。除了上面的 motion 转派，不参与 Codex/Gemini 选路。
- **Codex 生图（可选）**：`--image-gen`（需同时 `--write --agent codex`，并设置 `MA_IMAGE_CMD`）让 Codex 调你本机的生图命令。它会放开这一单 Codex 沙箱的全部联网，不只生图接口，所以默认不开。
- **音频与视频**：普通视频用 `--video`，同等额度优先 Astra 内置视频工具，`--review-video` 由 Gemini 专项审片。重要成片可用 `--agent both --review-video` 同时取 Astra 独立观察和 Gemini 分窗复核。纯 `--audio` 两家都能听：派 Codex 时脚本把音频绝对路径写进简报，没给 `--cwd` 就用音频所在目录，Codex 用 exec 工具读文件后原生收听（`routes.json` 的 `codex.audio_families` 限定已验证的家族）。`--agent both` 会先检查两路，任何一路不合法就一路都不启动。
- **派活提醒钩子**：Claude 在长任务里容易一路自己干到底。`hooks/delegate-nudge.mjs` 挂在 Claude Code 的 PostToolUse 上，同一会话连续 40 次工具调用没委派就提醒一次。
- **额度看板**：本机网页 http://127.0.0.1:7788 + Windows 托盘图标（三根竖条 = 三家剩余额度，低于 30% 变黄、低于 15% 变红），另有最近委派记录。

## 依赖

- Node.js 18+
- [Codex CLI](https://github.com/openai/codex)（`npm i -g @openai/codex`，已登录 ChatGPT 账号）
- Antigravity CLI `agy`（已登录 Google 账号）
- Python 3.10+；审片、压缩大视频和转换非 WAV 音频另需 `ffmpeg`/`ffprobe`，审片还需 Pillow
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
   | `MA_TMP` | 临时目录，也缓存压缩后的音视频，多人共用的机器建议设到自己的目录 | Node 使用系统临时目录下的 `claude-multi-agent`，Python 使用系统临时目录 |
   | `MA_CODEX_JS` | Codex CLI 的 `codex.js` | 先找 `%APPDATA%/npm/node_modules/@openai/codex/bin/codex.js`，再找 PATH 上的 `codex`（Windows 为 `codex.cmd`） |
   | `AGY_CLI` | Antigravity CLI 可执行文件 | PATH 上的 `agy` |
   | `MA_AGY_PROFILE` | agy 运行时用的隔离配置目录 | `~/.cache/claude-multi-agent/agy-profile` |
   | `MA_MEDIA_BIN` | 查找 ffmpeg/ffprobe 时优先搜索的目录，Windows 上要直接放着 `.exe`（可选） | PATH |
   | `MA_IMAGE_CMD` | `--image-gen` 时 Codex 调用的本机生图命令（可选） | 无，不设则不能用 `--image-gen` |
   | `MA_IMAGE_DOC` | 上面这个命令的说明文档路径（可选） | 无 |
   | `MA_ALLOW_BROWSER` | 设为任意值后，不再要求 Windows 沙箱里的 Codex 别启动浏览器 | 无 |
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
                      [--family 家族] [--effort 思考强度] [--image-gen]
node delegate.mjs status [--fresh]     # 当前各档位会用的模型 + 两边额度状态
node delegate.mjs quota                # 三家额度 + 最近委派（看板用的数据）
node delegate.mjs selftest             # 用假数据演示额度判定和路由
```

种类（kind）和默认去向：

| kind | 默认 | 说明 |
|---|---|---|
| code / debug / test | Codex | 真改文件加 `--write`，在 `--cwd` 里 workspace-write 沙箱运行 |
| frontend（别名 ui） | Codex | 照既定设计写页面和组件，最低 hard 档 |
| motion（别名 film、3d） | Claude 自己做 | auto 拒绝，Claude 额度偏紧时转给 Codex |
| design / visual / art | Claude 自己做 | auto 拒绝，指定 agent 可出备选稿 |
| review / plan | Codex 或 Gemini | 重要改动可用 `--agent both` 交叉评审 |
| research / longdoc / write / translate | Gemini | 长上下文、成稿、翻译摘要 |
| media | Codex 或 Gemini | `--video` 普通理解，`--review-video` 逐窗口审片 |
| video-review | Gemini 优先 | 正式审片，最低 hard 档 |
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
hooks/delegate-stop.mjs   Claude Code 钩子：重要成果没委派时，收尾前拦一次
test-routing.mjs        路由、时限、钩子的离线测试
test_bridge.py          Gemini 到时限后续接的离线测试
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

## 任务下限、额度与视频读件

自动派 Gemini 至少 Helium High。创意和专项复查常规 deep，偏紧可到 standard。独立评审、重要验收、多材料冲突和审片用 `review / workflow / multi-source / video-review`，至少 hard。高影响关键裁决用 `critical`，至少 max。 `--kind creative` 和 `--kind cross-check` 分别用于创意与专项复查。升降档之后仍检查下限，缺失所需家族或档位时回报失败。仅用户明确点名普通低档时使用 `--agent gemini --tier quick --effort low`。`node delegate.mjs gemini-mode` 与额度看板共用读数，供其他主控读取。离线测试：`node --test test-routing.mjs` 和 `python -B test_bridge.py`，不联网、不耗额度。看板兼容旧记录，可合并 `state/codex-gemini.jsonl` 中的本地派单摘要。两端只对新记录显示请求、最终档、额度状态及下限。

仅处理已获授权的视频。原生工具可能上传文件，仅本地要求走离线链路。带视频不可同时 `--write`。读不到、音轨缺失或文件未匹配时交代缺口，换通道前检查授权。帧级判断核对源帧时码和音频信号。 Codex 路径需要能调用 Video Understanding 的 Astra 客户端。`--video` 用于普通理解，`--agent codex --video` 可单独验证。文件路径通过简报交给内置工具，未增加 Codex CLI 参数。Codex 每份源片需要有成功的 metadata、视频引用和实际画面，有声片还须有音频。`video_evidence` 仅表示实际返回的时间窗和声画数量，不保证每帧覆盖或语义正确。跨两端使用 MP4，Gemini 需要听辨时附同段 WAV。`--review-video` 是 Gemini 专用分窗模式，`--agent both` 增加 Codex 对原片的独立观察。未启用视频工具时把 `codex.video_families` 设为空数组，双路审片将明确收敛为 Gemini。上传没连上时，简报要求 Codex 对同一文件最多传 3 次；整单读件失败最多自动重试 1 次，共用总时限（带视频默认 30 分钟）。工具报错摘要在回执的 `video_tool_errors`。

大视频会先压成副本，原片不动（`--review-video` 的副本只用于通看，逐段复查仍从原片取画面和声音）：Gemini 通道超过 15 MB 时压到约 12 MB、最长边 960；Codex 通道超过 24 MB 时压到约 18 MB、最长边 1280。帧率和第一条音轨保留，回执的 `video_proxies` 有记录，副本缓存在 `MA_TMP`，可以随时删。Codex 通道只接收不超过 512 MB 的 MP4 或 WebM 原片。重复传多条 `--review-video` 会改为同一轮通看，自动路由可能派给 Codex，要固定 Gemini 就加 `--agent gemini`。非 WAV 音频自动转成 16 kHz 单声道 WAV，文本自动识别 UTF-8、UTF-16、GB18030。

Gemini 看音视频的时限：平时不要手写 `--timeout`，带视频默认 30 分钟，手写的值低于 600 秒会自动提到 600 秒。`--video` 和 `--audio` 的简报会自动写上读件预算：完整读一遍，最多再补读一批，然后写结论。到时限仍没写完时，自动续接同一会话只要结论，最多再用 10 分钟，回执带 `rescued_after_timeout: true` 和 `warning`，这种结论的细节复查可能不完整。素材没读全、模型或会话对不上、续接的回答被截断时照旧报错。`--review-video` 分窗审片不做续接，有哪一段没看成会写进 `warning`。

电脑休眠的时间不计入单次运行的时限（Codex 看视频的总时限仍按时钟算）。途中休眠过的 Gemini 失败单等 60 秒后整单重跑一次，回执带 `rerun_after_sleep: true`。Windows 上到时限会连同后台的 CLI 子进程一起结束，其他系统只结束直接启动的那个进程。
