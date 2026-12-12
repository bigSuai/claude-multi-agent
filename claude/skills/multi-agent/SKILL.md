---
name: multi-agent
description: Claude 主控、按任务自动委派给 Codex CLI（GPT，ChatGPT Pro 额度）和 Antigravity CLI（Gemini Pro 额度）。用于：写/改/调试代码、照既定设计写前端页面和动效、跑测试、代码评审、长材料或多材料阅读、翻译摘要、成稿、图片/视频/音频理解、独立复核与第二意见（交付成稿、剧本、报告、方案、较大代码改动前默认复核一轮），以及用户说"委派/派给 codex/让 gemini 看看/多智能体/交叉复核/刷新额度/额度看板"时。模型和思考档位由路由脚本按任务难度与两边剩余额度自动选，始终用各家族最新版本。
---

# 多智能体委派

`<MA_HOME>` 是本仓库克隆到的目录，安装时请替换成实际路径。

入口（单一）：

```
node "<MA_HOME>\delegate.mjs" run --kind <种类> --tier <档位> [--agent auto|codex|gemini|both] (--task "…" | --task-file F) [--cwd 项目目录] [--write] [--image P] [--video P] [--audio P] [--text-file P] [--review-video P] [--timeout 秒]
node "<MA_HOME>\delegate.mjs" status [--fresh]
```

回执是 JSON：`agent / model / effort / tier_used / routing / ok / response / usage`。长任务（deep 以上或 --write）用 Bash `run_in_background` 跑，等通知再读结果。

## 什么时候派、派给谁

Claude 自己处理：和用户对话、拆任务、需要本会话上下文的小改动、最终核对与交付，以及**品牌方向、设计规范和最终截图验收**（见下文"前端与视觉分工"）。下面这些优先派出去，省 Claude 额度、用上各家所长：

| kind | 默认去向 | 说明 |
|---|---|---|
| code / debug / test | Codex | 在 `--cwd` 里真改文件要加 `--write`（workspace-write 沙箱）；不加则只读 |
| frontend（别名 ui、motion） | Codex（Astra） | 照既定设计写页面、组件、复杂动效/3D/交互；最低 hard 档（xhigh），重要页面 `--tier max`；默认超时 30 分钟 |
| design / visual / art | Claude 主导 | `--agent auto` 会被拒绝；要出备选稿用 `--agent codex`（Astra）、`gemini` 或 `both` |
| review | Codex 或 Gemini | 谁写的就让另一家评；重要改动用 `--agent both` 交叉评审 |
| plan | Codex/Gemini | 架构/方案草案，Claude 定稿 |
| research / longdoc / write / translate | Gemini | 长上下文、多材料对照、成稿、翻译摘要 |
| media | 视频 Gemini；纯音频 Gemini 或 Codex | 视频和审片（`--video`、`--review-video`）只走 Gemini；纯音频（`--audio`）两家都能听，按额度选，`--agent both` 可做第二通道 |
| vision | Gemini 或 Codex | 截图、图片内容识别（只是"看懂"，不是做设计） |

`--agent auto`（默认）按上表亲和度选，再看额度：首选方消耗明显快于匀速、另一方更闲时换过去；首选方 5 小时或周额度低于下限时改派；用得偏快时自动降一档。指定 `--agent codex|gemini` 则强制，额度低只提示。

能力约束优先于额度：带 `--write` 一律走 Codex（`--agent gemini --write` 直接拒绝）；带视频（`--video/--review-video`）一律走 Gemini：指定 `--agent codex` 或同时加 `--write` 会被拒绝，`--agent both` 自动收敛为 Gemini 单路（Codex 没有视频输入）；纯音频不强制，两家都行。`--agent both` 时脚本先把两路的路由、模型、档位都检查完，任何一路不合法就整体拒绝、一路都不启动；附件不存在也直接报错。

Gemini 通道是只读的（agy plan 模式），在隔离的空目录里运行，看不到 `--cwd`：要它读的代码或文档必须用 `--text-file` 逐个传入。它交回文本，Claude 落地。需要直接改代码的活给 Codex（Codex 能读 `--cwd` 整个项目，`--text-file` 也会内联进简报）。

## 视频和音频：先下载到本地再派

Gemini 只能读本地文件（MP4/WAV）。网上的视频先用 yt-dlp 之类下载到 scratchpad，再用 `--video` 或 `--review-video` 派给 Gemini（需要逐帧核对动作、口型、卡点时用 `--review-video`）。不要用浏览器播放、每隔几秒截图的方式自己看，那样太粗也费 Claude 额度。下载失败（要 cookie、被拦）时，先把原因和需要用户做的事告诉用户，问是否改用截图兜底，不要悄悄换成截图。

纯音频（WAV）也可以派 Codex（6.3 Astra 原生支持音频输入，2026-12-12 实测能逐字听出英文句子）。脚本会把音频的绝对路径写进简报，并在没给 `--cwd` 时把工作目录设为音频所在目录；Codex 用自己的 exec 工具读文件字节、原生收听，不跑语音识别程序；听不到时它会在回复第一行写 AUDIO_UNREADABLE，回执记为失败。只有 `routes.json` 里 `codex.audio_families` 列出的家族（目前只有 astra）能接音频，`--family sol` 之类会被拒绝。长度实测（2026-12-12，16 kHz 单声道 TTS，开头/中间/结尾放校验词、句子编号）：23 秒、1 分钟、2 分钟、5 分钟、10.5 分钟（19 MB）都完整听完，句子编号全对，一段 2–4 分钟；Codex 的听音工具会自动按 30 秒分段。10 分钟以上可以直接派；更长的没测，超过 20 MB 或非 WAV 时 routing 会提醒，建议先用 ffmpeg 转成 16 kHz 单声道 WAV。它自己把音频切成很多小段反复提交时额度会多耗几倍（5 分钟那次吃了约 77 万输入 token，10 分钟整段一次只用约 24 万），脚本已在简报里要求整段一次提交。需要台词、语气、环境声的重要结论，用 `--agent both` 两边各听一遍对照。

## 前端与视觉分工（2026-12-12 起）

依据：12-12 调研（WebDev Arena 真人投票前端专项 Opus 5.5 第一、截图找缺陷 Opus 明显领先；建站与审美类榜单 6.3 Astra 第一），用户同意改为混合分工，替代原来的"视觉/审美类一律由 Claude 亲自做"。

- **日常前端实现派 Codex**：照既定设计写页面、组件、复杂动效/3D/交互，用 `--kind frontend --write --cwd 项目`（`ui`、`motion` 按 frontend 处理），脚本保证至少 hard（Astra xhigh），`--effort` 也不能压到 xhigh 以下。默认在 Fast 下，Codex 若处于 burn/冲刺会再升到 max；一个简单演示页实测约 10 分钟。简报里给出设计规范：配色/字体/间距令牌、参考截图（`--image`）、要保留的类名和文件。
- **重要页面双稿比选**：Claude 与 Astra（`--tier max`）各出一版，分别截图，去掉来源标记后比较（可让 Gemini 匿名打分做参考：`--kind review --agent gemini --image A.png --image B.png`），Claude 择优并吸收另一版的长处。
- **Claude 保留**：品牌方向、设计规范、最终截图验收（截图看缺陷、对齐、响应式，再让 Codex 修）。Codex 在 Windows 沙箱里不能开浏览器，截图和浏览器验证由 Claude 用内置浏览器完成，Codex 回稿末尾的"待浏览器验证"清单逐项过。
- **海报、PPT 版式、图表样式、生图构图、插画仍由 Claude 主导**：`--kind design|visual|art` 在 auto 下被拒绝；要 Astra 出备选稿加 `--agent codex`，备选只作参考，由 Claude 取舍。

## 档位（Claude 按难度选，不写死模型名）

| tier | 用于 | Codex | Gemini |
|---|---|---|---|
| quick | 机械抽取、格式转换、简单问答 | astra low | hydrogen low |
| standard | 常规实现、摘要、普通改稿 | astra medium | hydrogen high |
| deep | 多文件改动、难调试、细致评审 | astra high | hydrogen xhigh |
| hard | 跨模块设计、疑难 bug、多约束方案 | astra xhigh | neon high |
| max | 最难且高影响、难回退、大型工程/迁移 | astra max | neon xhigh |

选档依据（2026-12-12 起）：Codex 全部用 Astra。6.3 Astra 在订阅里的可用量约为 6.2 Astra 的 3 倍、与 6.2 Sol 相近，能力明显更强，所以不再用 Sol。6.3 high 编码综合已超过 6.2 Astra max、耗时少约一半；xhigh 编码分和 high 持平、成本多约 56%，留给复杂推理和复核；max 对大型工程、迁移、长任务提升明显。

**persistent 档（手动）**：6.3 Astra 新增的长任务模式，会持续推进、主动做后续、时间预算会续期，成本约 high 的 9.5 倍，不进自动路由。适合"连续几小时修测试直到全过、盯渲染/CI 结果并继续修正"这类要反复迭代的活。用法：`--agent codex --effort persistent --timeout <秒>`（不写 --timeout 默认 4 小时上限），简报里写清完成条件和停止条件。`--effort` 也可以手动指定 ultra 等其他档位，必须是模型目录里有的。

家族→版本由脚本每小时从 `codex debug models` 和 `agy models` 实时解析，取同家族最高版本（GPT 6.2→6.5→7 自动跟上，即将下线的隐藏型号不选）。Codex 现在只用 astra（sol、terra、luna 列在 routes.json 的 excluded 里不用）。`status` 里出现 `unmapped_families` 说明上了新家族，按其定位改 `<MA_HOME>\routes.json` 的 families。

## 额度均衡原则

- 开工前不必每次看 status；`run` 自带额度判断。会话开头接到较大任务、批量派活前、或用户问额度时跑一次 `status`，按每家的 `mode` 调整自己的派活力度。
- 脚本按周额度给每家一个状态（阈值在 routes.json 的 quota 里）：

| mode | 条件 | 脚本自动做 | Claude 额外做 |
|---|---|---|---|
| burn | 离重置 ≤36 小时，且剩余比匀速所需多 20 个点以上 | 升一档；同类任务优先派它 | 把原本自己做的活（评审、写测试、查资料、方案对比）也派过去；重要改动用 `--agent both` 交叉评审 |
| normal | 其他情况 | 照常 | 照常 |
| save | 剩余不到匀速所需的 60% | 降一档；能换人就换给另一家 | 小活自己做，别派 |
| blocked | 周额度 <8% 或 5 小时额度 <15% | 跳过它；要改文件或处理视频这种非它不可的活仍会派，但降一档 | 能自己做就自己做，并告诉用户 |

- **冲刺期限**：`routes.json` 的 `deadlines` 里可以给某家设一个截止时间（例如重置卡快过期，要在那之前用完本周额度）。期限内脚本把它强制当 burn：升一档、排到候选第一位，翻译、长文档这类原本不归它的种类也会派给它，周下限不再拦（就是要用光），5 小时下限照旧。`status` / 看板里会显示"冲刺"和平均每小时要用掉多少。Claude 在冲刺期要主动多派：评审用 `--agent both`，原本自己做的活（查资料、写脚本、核对、第二意见）都派过去，档位往高了选。用户说"重置卡用了/用掉了"时，删掉 `deadlines` 里对应那条，否则会接着猛用刚恢复的额度。期限过了自动失效。
- **Fast 模式**：Codex 默认加 `service_tier="priority"`（Fast，约 2 倍速，额度按 2 倍扣），只有 save（省额度）和 blocked 时关掉用标准速度，不跟随 `~/.codex/config.toml` 的全局设置。burn 时即使用 `--agent codex` 指定也会升一档（save 降档只在 auto 时做）。
- **新模型**：同家族新版本（如 sol 6.2→6.3、hydrogen 4→5）由脚本每小时读 CLI 目录自动切换，即将下线的版本自动跳过。冒出 routes.json 没写的新家族不会自动启用，钩子会提醒一次（记在 `state/families-seen.json`），由 Claude 告诉用户再决定加进 families 还是 excluded。
- **手动指定家族**：`--agent gemini --family carbon --tier hard` 这类写法跳过自动选家族，仍用该家族最新版本、思考档位按 tier 取最接近的；可以用 excluded 里的家族。Gemini 4 Carbon 是深度推理/验证型，比 Neon 慢、Pro 额度约耗 3 倍，综合和编码不如 Neon XHigh，所以不进自动路由；跨系统根因调查、复杂架构复核、长材料多层关系核对时手动用它。
- **Gemini 网络抖动**：遇到 EOF、连接重置、Eligibility check failed、502/503/504 这类瞬时错误自动重试两次（间隔 15s、45s）；失败原因写进 `state/runs.jsonl`。
- burn 不等于为了花额度而造活：只是把已有的、本来就值得做的工作（复核、测试、第二意见）多派一些。
- 指定 `--agent` 时脚本不做 save 降档，只在 `routing` 里提示状态；burn（含冲刺期）仍会升一档，免得快作废的额度浪费。
- `node "<MA_HOME>\delegate.mjs" selftest` 用假数据演示各状态的判定和路由。
- Codex 额度读数来自它自己的会话记录和每次委派的回执；`stale: true` 表示读数超过 6 小时，参考价值下降。

## 额度看板

- 看板：双击 `<MA_HOME>\dashboard\open-dashboard.cmd`（启动托盘程序，本机 http://127.0.0.1:7788），显示 Claude、Codex、Gemini 的 5 小时和周额度、重置时间、匀速线和最近委派。
- Codex 和 Gemini 的读数看板自己取。Claude 的套餐额度只有桌面版的 `mcp__ccd_session_mgmt__get_usage` 读得到，所以由 Claude 会话写入：用户说"刷新额度"、跑 `status` 前、或长任务里顺手时，调一次 get_usage，把返回的 plan 对象存进去：
  `node "<MA_HOME>\delegate.mjs" claude-save --json '<plan 对象 JSON>'`
  get_usage 报 unavailable 时隔一分钟再试一次，仍不行就如实告诉用户。
- 看到 Claude 5 小时额度剩得少（低于 30%）时，把能派的活更多派出去，给 Claude 自己留余量。

## 交付前复核

重要成果交给用户前（成稿、剧本、长文改稿、报告、方案、较大的代码或配置改动），默认派另一个模型复核一轮：`--kind review`，成稿和长文用 `--text-file` 把原稿、新稿、修改说明传给 Gemini，代码交给 Codex；请它按"阻断 / 改进 / 待证"三类给意见，Claude 逐条核对后再交付。创作类内容由 Claude 写，但复核照样派。Claude 主导的设计稿（品牌方向、海报、PPT 版式等，由截图验收把关）、很小的改动、用户说不用时可以跳过，在回复里一句话说明为什么。

`hooks/delegate-stop.mjs` 是 Stop 钩子：一轮里做了 6 次以上成功的工具调用、有文件产出或改动、却一次没委派，收尾时会拦一次提醒（只拦一次，不会死循环）。

## 简报要求

每次委派写清：目标、输入（文件路径/材料）、约束（别动哪些文件、风格、语言）、交付格式、验收方式。不放凭据。Codex `--write` 时给准确 `--cwd`，并说明只改哪些路径。

## 收回结果

- 读回执 `ok`；失败时看 `error`，额度或登录问题如实告诉用户，可换另一家重派一次。
- Codex 改了文件：Claude 用 git diff / 读文件核对，跑测试，再交付。不要只转述它的总结。
- 交给用户的结论里说明哪部分由谁完成（例："实现：Codex gpt-6.2-sol@high；评审：Gemini neon"）。
