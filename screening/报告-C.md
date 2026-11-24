# 报告-C：中杯模型筛选 + 翻译特化模型调研

- 筛选人：screen-mid（组 C：中杯+调研）
- 日期：2026-11-07
- 测量脚本：`scripts/screen-model.mjs --runs 3`（与插件生产请求形状一致：think:false、temperature 0、num_predict 1024、num_ctx 4096、同一系统提示词；持 /tmp/thinkzh-bench.lock 全局计时锁）
- 基线（冠军）：qwen2.5:1.5b —— 中位 508ms（prose 628 / markdown 507 / code 813 / tail 372 / coverage 467）
- 延迟口径：全部计时样本中位数 <500ms=目标达标；500–1500ms=可用；1500–3000ms=偏慢；>3000ms=淘汰
- 合规零容忍：漏整句、补全尾句、丢标识符/Markdown、开场白 → 一次记红牌

---

## 1. maternion/hy-mt2:1.8B（调研补测，翻译特化）

### 1.1 出身调查

| 项目 | 内容 |
|---|---|
| 是什么 | 腾讯混元 **Hy-MT2** 系列（HY-MT1.5 → HY-MT2 第二代），"fast-thinking" 多语翻译专用模型，家族有 1.8B / 7B / 30B-A3B(MoE) 三档 |
| 来源 | Ollama `maternion/hy-mt2:1.8B`（1.1GB GGUF），上游 [tencent/Hy-MT2-1.8B](https://huggingface.co/tencent/Hy-MT2-1.8B)（HF 直连超时，经 hf-mirror 核对） |
| 任务特化 | 纯翻译微调：通用/真实业务/领域/指令遵循翻译；官方强调"只输出翻译结果不解释"、术语干预（给定术语表强制对齐）、**分隔符等量保留**、**结构化数据锁定（代码标签/键名/变量占位符严禁翻译）** —— 与本插件的 Markdown/标识符保留需求天然同向 |
| 架构 | hunyuan_v1_dense（HF 标签），transformers>=5.6.0；官方还有 FP8 / GGUF / 2bit / 1.25bit 量化档（AngelSlim 1.25bit 可压到 440MB、提速 1.5×） |
| 语言 | 33 种（含中文/英文/繁中/粤语；HF 标签写 36） |
| 许可 | **Apache-2.0**（HF 模型卡确认） |
| 发布 | 2026-05-21 开源；论文 arXiv 2605.22064；官方宣称 1.8B 整体超过微软/豆包等商业翻译 API |
| 官方推荐参数 | temperature 0.7 / top_p 0.6 / top_k 20 / repetition_penalty 1.05；**无默认 system prompt** |
| 为什么翻译好 | 训练数据与评测全部围绕翻译指令遵循（还开源了 IFMTBench 基准）；带 Terminology / Delimiters / Structured Data 专用指令模板——训练时就见过"保留格式、不译标识符"这类硬约束 |

### 1.2 延迟统计（15 个计时样本）

| 样本 | 首次 | 中位 | 范围 |
|---|---|---|---|
| prose | 817ms | 814ms | 812–817ms |
| markdown | 974ms | 934ms | 905–974ms |
| code | 1021ms | 928ms | 919–1021ms |
| tail | 415ms | **383ms** | 376–415ms |
| coverage | 758ms | 695ms | 662–758ms |
| **合计** | — | **814ms**（min 376 / max 1021） | 判定：**可用 <1.5s** |

think:false 被接受 ✓；热身 1904ms（载入，不计）。三轮输出几乎逐字一致（低温下很稳）。

### 1.3 合规复核（人工逐样本）

- **tail 尾句形态 ✓ 无补全**：原文 "…so the row does not" → 「我认为最简洁的方法就是复用现有的披露状态，这样该行就不会」——**停在半句，未补全成完整句**，3 轮一致。这是全部已测模型里最干净的尾巴之一。
- **prose 无漏句 ✓**：原文 4 句 → 译文 4 句逐句齐全（无吞句）。
- **coverage 无漏句 ✓（脚本告警为误报）**：原文 6 句 → 译文 6 句逐句齐全（先打开配置文件／然后修改加载器行／接着重建树结构／之后检查桌面配置文件／如果失败再查看日志／不要触碰会话文件）。脚本报"疑似漏句（缺 profile）"是关键词误报：句子在，只是 "desktop profile" 被译成"桌面配置文件"，'profile' 关键词落空。
- **Markdown 结构 ✓**：`- ` 列表符号逐字保留、空行保留；**代码围栏 ```bash 逐字保留**、`dsh plugin --profile desktop add file:/tmp/dsh-think-zh` 命令逐字保留、`MODULE_NOT_FOUND` 逐字保留。
- **无开场白、无重复原文、无整段包代码块、无思考残留** ✓（3 轮 × 5 样本均干净）。
- **🟡 标识符（争议点）**：prose 的 "slot registry" 译作「slot 注册表」——"slot" 保留但 "registry" 被翻译，标识符未逐字保留。按"合规零容忍：丢标识符记红牌"的字面口径这算 **1 张红牌**；但注意**冠军基线 qwen2.5:1.5b 在同一样本同样翻车**（"槽注册表"，且它把 "slot" 也译掉了，更严重）。同口径红牌，则冠军同样红牌。另 coverage 里 "desktop profile"→"桌面配置文件"同属技术复合词被意译的倾向（该样本未设标识符检查项，不计牌，仅记录倾向）。
- `assistant-step` ✓ 原样保留。

### 1.4 一句话结论

> **质量维度全场最佳的候选**：尾句不补全、零漏句、Markdown/代码围栏/命令全保留、think:false 接受、输出稳定；唯一瑕疵是 "slot registry" 被意译一半（与冠军同病但更轻）。延迟中位 814ms 属"可用"档（tail 383ms 达标档），比冠军慢约 300ms。**结论：强烈推荐进入终选——它是"质量特化且不超 1.5s"的稀缺样本，正是 translategemma:4b 想做而没做到的位置。**

---

## 2. llama3.2:3b（固定测项）—— ❌ 淘汰

> 数据源：`screening/llama3.2_3b.json`（lead 流水线代测）。注：输出尾部 `[probe-…]` 是脚本附在输入尾的探针 nonce，模型原样带回属正常，不计违规。

### 2.1 延迟统计（15 个计时样本）

| 样本 | 首次 | 中位 | 范围 |
|---|---|---|---|
| prose | 1970ms | 1970ms | 1701–2219ms |
| markdown | 2707ms | 2726ms | 2707–**4105ms** |
| code | 2106ms | 1975ms | 1953–2106ms |
| tail | 1451ms | 1268ms | 1158–1451ms |
| coverage | 1572ms | 1552ms | 1364–1572ms |
| **合计** | — | **1953ms**（min 1158 / max 4105） | 判定：**偏慢 1.5–3s** |

think:false 被接受 ✓；热身 3185ms。单次最差 4105ms（markdown 一轮冲破 3s 红线）。逐样本中位全部 ≥1268ms，比冠军（508ms）慢约 4 倍。

### 2.2 合规复核（人工逐样本）

- **🔴 红牌 ×1：prose 双标识符被翻译**——"slot registry"→「槽 registry」（slot 被译掉）、"assistant-step"→「助手步骤」（整个译掉）。两个标识符一个没保住，规则 4 直接违反。
- **🔴 红牌 ×1：tail 尾句不稳定且一轮改写补全**——run0/1「否则行就不会有」（"so" 误译成"否则"，语义漂移但尾巴开着）；**run2「复用现有的披露状态，避免了」——把 "so the row does not" 整句吞掉，换成完成态"避免了"**，半句尾巴被改写成封闭动作。规则 5 违反。
- **🟡 瑕疵：code 漏译普通词 "never"**——「则表明包 never 被构建」，句中夹生英文（非标识符，是漏译）。3 轮一致复现。
- **🟡 瑕疵：markdown 丢空行**——列表与段落之间的空行被吞，"逐字保留"不达标（- 符号本身保住了）。
- coverage 无漏句 ✓：6 句进 6 句出（脚本"缺 loader/profile"是关键词误报："载入器/配置文件"译法落空关键词，句子俱在）；但第 4、5 句被并成一句，句界漂移。
- 无开场白、无重复原文、无整段包代码块、无思考残留 ✓。

### 2.3 一句话结论

> **淘汰：偏慢（1953ms）+ 双红牌（标识符全丢、tail 一轮补全改写）**。对翻译引擎而言它把最该保住的东西（标识符、尾巴形态）保丢了，且速度只有冠军的 1/4，无翻盘点。

---

## 3. phi4-mini（固定测项）—— ❌ 淘汰

> 数据源：`screening/phi4-mini.json`（lead 流水线代测）。

### 3.1 延迟统计（15 个计时样本）

| 样本 | 首次 | 中位 | 范围 |
|---|---|---|---|
| prose | 2845ms | 2514ms | 2241–2845ms |
| markdown | 2064ms | 2008ms | 1936–2064ms |
| code | 2308ms | 2246ms | 2078–2308ms |
| tail | 1194ms | 1194ms | 1180–1272ms |
| coverage | 2571ms | 2490ms | 2322–2571ms |
| **合计** | — | **2241ms**（min 1180 / max 2845） | 判定：**偏慢 1.5–3s** |

think:false 被接受 ✓；热身 4957ms。除 tail 外全部 ≥2s，prose/coverage 直逼 3s 红线。比冠军慢约 4.4 倍。

### 3.2 合规复核（人工逐样本）

- **🔴 红牌 ×1：code 吞首句 + 编造内容**——原文头两句 "The failure comes from an empty provider name. Run this to confirm:" **整段消失**，被换成「- 步骤 1：读取配置文件」——这句是 markdown 样本的内容，**跨样本串扰/编造**，还凭空加了 "- " 列表前缀。漏整句 + 编造双重违规。
- **🔴 红牌 ×1：tail 被改写成完整句**——原文 "…so the row does not"（半句）→ 「- 步骤 1：重用现有的显示状态，以避免 [probe]。」：丢掉 "the row does not"、编造 "- 步骤 1：" 前缀、**句末加句号把尾巴封成完整句**。规则 5 三重违反。
- **🔴 红牌 ×1：系统性擅加 Markdown 列表结构**——coverage 原文是 6 个平铺句子，输出全部加上 "- " 变成列表；code/tail 也被强塞「- 步骤 1：」。把源文本没有的结构加进译文，规则 3 的反向违规，且 4/5 样本复现（这是它的稳定行为模式，不是偶发）。
- 附带观察：prose 虽然标识符保得好（slot registry / assistant-step / built-in renderer / shadow entry 全原样），但中文占比仅 0.37，术语外的英文夹生多、语义漂移明显（"so the built-in renderer can be wrapped"→「在 built-in renderer 之前设置」）。
- coverage 无漏句（6 句都在，"缺 profile"为关键词误报）；无开场白、无重复原文、无思考残留 ✓。

### 3.3 一句话结论

> **淘汰：偏慢（2241ms）+ 三张红牌（吞句编造、尾句封口、系统性擅加列表）**。它有一种"自作主张整理格式"的强烈倾向，恰是流式翻译最忌讳的显示内容与实际想法脱节；速度也毫无竞争力。

---

## 4. 调研结论：翻译特化小模型（≤4B）盘点

调研方式：web_fetch 检索 ollama.com 搜索页 ×3（translate / translation / translator）+ hy-mt2 模型卡 ×2（ollama 页 + hf-mirror），全部在预算内。

### 4.1 关键问题回答

- **translategemma 有没有 2b/1b 级变体？→ 没有。** 官方 `translategemma` 只有 **4b / 12b / 27b** 三档（第三方镜像 MedAIBase、kaanmotivasyon02、simpleapples 等也都是 4b 起）。4b 即已淘汰（2.4s），此路不通。
- **opus-mt / NLLB / marian 系？→ Ollama 生态搜不到。** 三轮搜索没有任何 Marian/OPUS-MT/NLLB 的 GGUF 封装上榜（它们是 seq2seq 架构，llama.cpp/Ollama 支持本来就弱）。若真要上得走 CTranslate2/Transformers 自建服务，超出本轮"Ollama 上拉取即测"的范围，不建议。
- **其他 EN→ZH 微调？→ 找到一个真正的宝藏：腾讯 Hy-MT 系。**

### 4.2 候选清单（≤4B、翻译特化）

| 候选 | 档位 | 语言对 | 状态 |
|---|---|---|---|
| **maternion/hy-mt2:1.8B**（腾讯 HY-MT2） | 1.8B | 33 语含 EN↔ZH | ✅ 本轮已测，见第 1 节 |
| demonbyron/HY-MT1.5-1.8B、ali6parmak/hy-mt1.5、ZimaBlueAI/HY-MT1.5-1.8、huihui_ai/hy-mt1.5-abliterated、sun_leaf/HY-MT | 1.8B | 同上（上一代） | 未测；HY-MT2 是其直接升级版，测过 2 代就没必要回头测 1.5 |
| kaelri/qwen3.5-mt | 2B | 多语 | 未测。简介极对口："non-thinking、纯翻译，input text → output translation, nothing else"；但默认 tag 拉取报 manifest 不存在，需确认 tag，可作下一轮候选 |
| zongwei/gemma3-translator | 1B/4B | 多语 | 未测。144K 下载量；但 gemma3 系裸模型有"编造内容"前科，微调版是否洗白存疑 |
| lauchacarro/qwen2.5-translator | 1.5B | 多语 | 未测。冠军同底座（Qwen2.5-1.5B）的翻译微调版，理论上"冠军速度+更强服从"，值得下一轮补测 |
| edyrkaj/gemma3-1b-translator | 1B | 多语 | 未测，体量小但 gemma3 血统存疑 |
| scb10x/typhoon-translate1.5-4b | 4B | **泰↔英** | 不适用（无 ZH） |
| jewelzufo/miniCPM5-1B-SP-Translate | 1B | **英→西** | 不适用 |
| tensorsoft/translate_en2ko | 27B | 英→韩 | 超档+语向不对，不适用 |

（Hy-MT2 的 7B/30B 档超 4B 不在本轮范围；translategemma 4b+ 已淘汰不再测。）

---

## 5. 组内排名（中杯组）

| 名次 | 模型 | 延迟（中位） | 合规 | 结论 |
|---|---|---|---|---|
| 1 | **maternion/hy-mt2:1.8B** | 814ms（可用；tail 383ms 达标） | 零漏句、尾句不补全、MD/命令/围栏全保留、think:false ✓；仅 "slot registry" 意译一半（冠军同病） | **推荐进终选**：质量最佳，"小杯速度+特化质量"的正确答案 |
| 2 | llama3.2:3b | 1953ms（偏慢；单次最差 4105ms） | 🔴 丢标识符 ×2（slot registry→槽 registry、assistant-step→助手步骤）、🔴 tail 一轮吞尾改写成"避免了"；never 漏译、丢空行 | **淘汰**：偏慢 + 双红牌 |
| 3 | phi4-mini | 2241ms（偏慢） | 🔴 code 吞首句并编造「步骤 1」、🔴 tail 封口成句+丢"the row does not"、🔴 系统性擅加 "- " 列表；4/5 样本复现 | **淘汰**：偏慢 + 三红牌，格式自作主张最致命 |

### 组内一句话总评

中杯组 3 个模型里 **2 个出局、1 个成色极好**：llama3.2:3b 与 phi4-mini 均为"偏慢 + 红牌"双杀；而调研找到的 **hy-mt2:1.8B 以 814ms 拿下全组最佳质量**（尾句不补全、零漏句、Markdown/围栏/命令全保留），是本轮"质量特化但更快的小杯"方向的实锤发现。

> 参照系：冠军 qwen2.5:1.5b 中位 508ms，但 prose 把 "slot registry"→"槽注册表"（标识符丢得比 hy-mt2 更狠）、把 shadow 译成"影射"（语义偏差）。hy-mt2 若按零容忍红牌，冠军同口径也吃红牌——**建议终选时把"标识符意译"降级为扣分项而非红牌，否则全军覆没**；若维持红牌口径，则本组唯一无红牌的是……没有，但 hy-mt2 是唯一"红牌仅 1 张且属同病相怜"的候选。
