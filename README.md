# Rise Editable Translator Helper 

精简版功能：

- 每个可编辑区域三个按钮：
  - `译`：把该区域“源语言”翻译为“目标语言”（默认中文 -> 越南语）
  - `重`：重新翻译一次（忽略缓存，基于上一次翻译前原文，使用更高随机性）
  - `还`：恢复到上一次翻译前
- 页面右侧中间一个全局开关：
  - `自动译:开/关`
  - 默认关闭；开启后会实时监测动态页面，并自动翻译当前视口附近出现的可翻译内容
  - 当 URL 发生变化（进入新页面或 SPA 路由切换）会自动关闭，避免误翻译
- `自动译` 下方新增 `语言:源→目标` 按钮：
  - 默认：保留英语、源语言中文、目标语言越南语
  - 点击后会展开下拉菜单，可修改 3 个选项：保留语言 / 源语言 / 目标语言
  - 设置会保存在浏览器本地（长期有效，直到用户再次修改）

## 如何使用

飞书教程：https://lh65breby7.feishu.cn/wiki/H01LwBB3siHE4TkcTVmcPf59nAh

1. Open `chrome://extensions`.
2. Enable `Developer mode`.
3. Click `Load unpacked`.
4. Select folder: 选中当前这个文件夹
5. 删除：chrome://extensions 页面管理插件。

## Translation engine

- API: `https://api.siliconflow.cn/v1/chat/completions`
- Short-text model: `Qwen/Qwen2.5-7B-Instruct`
- Long-text model: `deepseek-ai/DeepSeek-V3.2`
- Free engine mode: 默认 `prefer_free`（先尝试免费 Google/Microsoft 翻译，再回退到大模型）
- Model routing:
  - 短的一句话优先走 `Qwen/Qwen2.5-7B-Instruct`
  - 长句/长段直接走 `deepseek-ai/DeepSeek-V3.2`
  - 短句模型超时会自动回退到 `deepseek-ai/DeepSeek-V3.2`
  - 若输出里仍夹带中文，会自动用 DeepSeek 严格模式重试一次
  - 同一可编辑区多段文本会携带完整上下文一次性请求，模型返回 JSON，程序再按段写回
  - 免费引擎可用时，优先使用免费翻译（通常更快）；失败再自动回退大模型

## Performance & reliability

- 去重翻译请求（相同文本命中缓存）。
- 长文会按段落/句段拆分后再翻译，降低单次请求体积。
- 自动翻译目标并发处理（前台并发 4）。
- 后台分块并发请求（`12`/chunk, `4`并发，优先稳定）。
- 对 DeepSeek 的长段翻译采用逐段单独上传，降低长文本超时概率。
- 后台请求动态超时：短句 15 秒起步、长句 32 秒起步，随文本量增加（有上限），并重试 2 次。
- 前台消息等待动态超时：
  - 短句按 18 秒起步
  - 长句/长段按 32 秒起步
  - 都会随文本量增加并自动重试 1 次
- 自动译失败会显示错误原因（节流提示），并对同一区域退避几秒后再重试。
- 执行 `还` 后会对该区域短暂冷却，避免自动译马上覆盖恢复结果。
- 执行 `还` 后，该区域会切换为手动模式：自动翻译不再接管该区域，只响应手动按钮操作。
- 混合文本会按“源语言”片段翻译，其他语言片段默认保留原样。

## Notes

- 表格翻译时会使用快照写回，避免首行文本错位/后移问题。
- 如果遇到 `Extension context invalidated`，先在扩展页 `Reload`，再刷新当前页面。
