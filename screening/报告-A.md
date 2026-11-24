# 超小杯组（A）筛选报告：qwen3:0.6b / smollm2:360m / gemma3n:e2b

- 计时工具：`scripts/screen-model.mjs --runs 3`（生产请求形状：think:false、temperature 0、num_predict 1024、num_ctx 4096，持全局计时锁）
- 对照基线：冠军 qwen2.5:1.5b（中位 508ms；prose 628 / markdown 507 / code 813 / tail 372 / coverage 467）
- 复核口径：延迟按全部计时样本中位数分档（<500 目标 / 500–1500 可用 / 1500–3000 偏慢 / >3000 淘汰）；合规零容忍：漏整句、补全尾句、丢标识符/Markdown、开场白，出一次记红牌
- 人工复核说明：输入尾部的 `[probe-…]` 是脚本防泄漏探针，模型原样带出属正常（冠军也带出），不计违规；`/no_check` 之类凭空多出的 token 才算幻觉

---

## 1. qwen3:0.6b —— ❌ 淘汰（漏整句红牌 ×2）

### 延迟统计（15 计时样本）

| 指标 | 值 |
|---|---|
| 总中位 | **399ms**（目标达标 <500ms，快于冠军 508ms） |
| 范围 | 193–524ms |
| prose / markdown / code / tail / coverage 中位 | 420 / 236 / 467 / 196 / 399 ms |
| think:false | 被接受（无需绕过） |
| 热身 | 1614ms（不计入） |

### 合规判定（逐样本 ×3 次运行人工复核）

| 样本 | 判定 | 问题 |
|---|---|---|
| prose | 🔴 红牌 | **漏整句**：首句 "The user wants the reasoning text translated into Chinese while streaming." 3/3 全丢；末句 "The session log must stay untouched." 2/3 丢（仅 run1 保留）。另：run1 把标识符 slot registry→「槽注册表」、assistant-step→「助理步骤」翻译掉（标识符处理不稳定）；凭空加 "- 第 1 步：" 列表结构（原文无列表）；run3 幻觉出 `/no_check` token |
| markdown | 🔴 红牌 | **漏整句**：列表后段落 "Now I should verify the tree rebuilds without touching the desktop profile." 3/3 全丢。列表项本身保留（"- Step 1/2"→"- 第 1 步/第 2 步"，与冠军一致） |
| code | 🟡 | 围栏、命令 `dsh plugin --profile desktop add …`、`MODULE_NOT_FOUND` 逐字保留；但凭空加 "- " 列表符号（原文无），"provider name" 误译「插件名称」 |
| tail | 🟡 | 未补全成完整句（底线守住），但**削头+改写**："I think the cleanest approach is to" 整段丢弃，"so the row does not"→「避免」（丢 "the row" 主语、"does not" 改写成 "avoid"，与「这样行不会」语义脱节） |
| coverage | 🟡 | 6 句全译、无漏句（脚本「缺 profile」警报核实为把 profile 译成「配置」，非漏句）；但 glossary 术语 profile→「配置」、session→「会话」未保形，且 config/profile 都译成「配置」造成术语碰撞 |

其他：无开场白、无思考残留、无整段代码块包裹。但 prose/tail/code 均凭空添加 "- " 列表符号（原文没有的结构），违反「Markdown 结构逐字保留」。

### 典型输出摘录

> 输入（prose，4 句）→ 输出（run2）：`- 第 1 步：检查 slot registry，先在较低优先级下设置 assistant-step 的映射，以便内置渲染器可被包裹。  [probe…]`
> → 首句、末句双双消失，还凭空编了「第 1 步」。

> 输入（markdown 尾句）`Now I should verify the tree rebuilds without touching the desktop profile.` → 3/3 输出中完全不存在。

> 输入（tail）`…so the row does not` → `- 重用现有披露状态，避免[probe…]`（削掉开头、把半句改写成「避免」）

### 一句话结论

延迟全场最快（中位 399ms 达标），但**系统性吞句**（prose 丢 1–2 句、markdown 丢尾段）+ 结构幻觉，比慢更危险——按规则 7 直接淘汰，快也救不回来。

---

## 2. smollm2:360m —— ❌ 淘汰（>3s + 重度不合规，双重红牌）

### 延迟统计（15 计时样本）

| 指标 | 值 |
|---|---|
| 总中位 | **11931ms**（>3s，直接淘汰） |
| 范围 | 756–15511ms |
| prose / markdown / code / tail / coverage 中位 | 784 / 12852 / 1649 / 12275 / 12634 ms |
| think:false | 被接受（但没用——模型照样跑飞） |
| 热身 | 1360ms（不计入） |

prose/code 两组虽然快（0.8–1.7s），但那是因为它**根本没翻译**、直接回显输入；一旦真进翻译模式就复读到 1024 token 上限，12–15.5s。

### 合规判定（逐样本 ×3 次运行人工复核）

| 样本 | 判定 | 问题 |
|---|---|---|
| prose | 🔴 红牌 | 3/3 输出为 `原文: <英文原文>` —— **原样回显输入**，零翻译（中文占比 1%），还套上提示词示例里的「原文:」格式 |
| markdown | 🔴 红牌 | 3/3 **跑飞复读**：无限循环「原文: …/译文: - 第 1 步：读取配置文件…」直到 1024 token 耗尽（12.1–15.5s）；译文部分还是错的（"patch the loader so the new row is inserted"→「检查配置文件后，将新的 row 添加到配置文件中」）；原样本第 3 句整段丢 |
| code | 🔴 红牌 | 3/3 **原样回显英文原文**（中文占比 0%），还擅自加空行重排版 |
| tail | 🔴 红牌 | 3/3 复读机模式：反复刷系统提示词里的示例对「原文: - Step 1: read the config file / 译文: - 第 1 步：读取配置文件」，**尾句内容完全丢失**，根本没碰原文 |
| coverage | 🔴 红牌 | 3/3 复读机模式：编造「Step 1…Step 11: read the config file」无限循环，6 句原文**全部蒸发**（脚本报缺 loader/tree/profile/log/session，人工核实：连 config 句都没译，全漏） |

其他：把系统提示词 few-shot 示例当模板反复回显（`原文:/译文:` 对）= 回显提示词；无思考残留（think:false 生效），但这无关紧要了。

### 典型输出摘录

> prose 3/3：`原文: The user wants the reasoning text translated into Chinese while streaming. … [probe…]`（原文一字不动贴回来）

> tail 3/3：`原文: - Step 1: read the config file\n译文: - 第 1 步：读取配置文件\n\n原文: - Step 1: read the config file\n译文: - 第 1 步：读取配置文件\n…`（无限复读示例，原文尾句根本没出现）

### 一句话结论

延迟灾难（中位 11.9s）+ 行为灾难（要么回显原文不翻译、要么复读示例跑飞到 token 上限），五样本全红牌，无任何挽救价值，光速淘汰。

## 3. gemma3n:e2b —— 待流水线出数后补

---

## 组内排名（待全部完成后定稿）

（待补）
