# 翻译模型筛选（2026-11-07）

三轮并行窗口、10 个候选模型，全部按插件的**生产请求形状**实测（同一系统提示词、
`stream:false`、`think:false`、`temperature 0`、`num_ctx 4096`）。

- 结论与总表：`总报告.md`
- 分窗口原始结论：`报告-A.md`（qwen 系）、`报告-B.md`（llama/smollm 系）、`报告-C.md`（gemma/phi 系）
- 每模型原始计时与判定：`<模型名>.json`
- 插件级端到端基准：`plugin-bench-*.json`

**终选（用户拍板不分主次、手动切换）**

| 模型 | 中位延迟 | 定位 |
|---|---|---|
| `qwen2.5:1.5b` | 508ms | 默认，最快 |
| `maternion/hy-mt2:1.8B` | 814ms | 腾讯 Hy-MT2 翻译专用，术语/结构更稳 |

复现：

```bash
node scripts/screen-model.mjs --model qwen2.5:1.5b --runs 3 --outdir screening
```
