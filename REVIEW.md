# pi-cache-optimizer 代码审查

## 架构与设计

### 目录与加载入口

Pi 从包清单的 `pi.extensions` 找到唯一入口 `./index.ts`，调用其默认导出并传入 `ExtensionAPI`。包内别名 `#extension` 也指向同一文件。发布清单直接包含 TypeScript 入口、`src/` 和变更日志，类型检查使用 `tsc --noEmit`。定位见 `package.json:18–38`、`index.ts:507`。

| 位置 | 职责 |
| --- | --- |
| `index.ts` | 装配内部模块，持有扩展实例状态，向 Pi 注册事件与命令。另有供测试使用的具名导出（`index.ts:126`）。 |
| `src/` | 按职责平铺的 TypeScript 模块，涵盖模型识别、请求改写、统计、诊断和配置修复。 |
| `tests/`、`scripts/` | Node 测试经 jiti 加载 TypeScript；两个维护脚本分别检查模块依赖图和发布包（`package.json:32–38`）。 |
| `benchmarks/` | 提示词前缀、供应商用量、真实缓存和统计刷新基准。`real-cache/` 中的实验扩展独立于发布入口。 |
| `docs/agents/`、`.trellis/`、`.pi/`、`.github/` | 仓库协作说明、Trellis 工作流、项目级 Pi 配置及 GitHub 自动化。 |

### Pi 注册与数据流

| 阶段 | 注册点与职责 |
| --- | --- |
| 会话生命周期 | `session_start` 同步模型保留策略、安装缓存提示服务并在后台恢复统计；`session_shutdown` 关闭刷新、等待在途工作、落盘并卸载服务；`model_select` 同步新模型状态（`index.ts:1747–1797, 1831–1870`）。 |
| 请求准备 | `before_agent_start` 处理系统提示词；`turn_start`、`before_provider_headers`、`before_provider_request` 分别衔接轮次、请求头和载荷处理。路由模型、缓存键、工具顺序和供应商兼容规则在这些入口会合（`index.ts:1871–2092`）。 |
| 响应与统计 | `after_provider_response` 处理供应商响应并关联请求；`message_end` 确定实际模型，选择适配器并归一化用量。错误或中止的消息跳过计数；有效用量更新内存统计后调度持久化和页脚刷新（`index.ts:2093, 2217, 2329–2370, 2404–2451`）。 |
| 辅助事件 | `tool_execution_end` 触发后台刷新，`cache_warming_decision` 按配置参与预热决策，`agent_settled` 清理请求关联记录并刷新状态（`index.ts:1799–1829`）。 |
| 用户命令 | `pi.registerCommand("cache-optimizer", …)` 注册命令和参数补全。命令先等待统计恢复，再委托 `src/command.ts` 创建的处理器执行统计、诊断、配置、修复或回滚等操作（`index.ts:2453–2503`）。 |

### 主要模块与依赖

- **模型识别与路由**。`model-detect.ts`、`model-identity.ts` 和 `routing.ts` 提供模型判别与实际路由解析。`adapters.ts` 组合这些能力和 `usage.ts`，向入口提供统一的模型匹配与用量归一化接口（`src/adapters.ts:1–22`）。
- **请求处理**。`prompt-rewrite.ts` 处理系统提示词，`tool-ordering.ts` 规范工具顺序，`request-payload.ts` 处理缓存键、会话亲和请求头和 Anthropic TTL。`retention.ts`、`retention-sync.ts` 管理保留策略，`request-state.ts`、`provider-errors.ts` 支撑请求关联与错误识别（`index.ts:25–33, 38–48`）。
- **统计与状态**。实例闭包维护当前会话、进程和累计统计视图，以及关联请求的临时记录。一次用量更新会写入三个内存桶，进程桶仅驻留内存（`index.ts:2406–2438`）。`stats-store.ts` 管理分片与重置代次，`stats-archive.ts` 压缩并汇总历史分片，`stats-refresh.ts` 调度刷新，`stats-report.ts` 为命令与页脚组织展示数据（`index.ts:16–19, 36, 40`）。
- **配置、诊断与修复**。`config.ts` 解析环境变量和持久配置；`compat-config.ts`、`compat-advice.ts` 和 `diagnostics.ts` 解释模型兼容配置并生成建议。`models-json-fix.ts` 与 `prompt-cache-key-config.ts` 分别处理模型文件和扩展配置的修复、回执与回滚，入口同时引用 JSONC 编辑与原子文件操作模块（`index.ts:9–15, 21–24, 32–38`）。
- **外部依赖**。清单声明唯一宿主对等依赖 `@earendil-works/pi-coding-agent >=0.82.0`；运行时通过其 `getAgentDir()` 定位状态目录和模型文件，并使用 Node 内置的文件系统、路径和加密模块。`@earendil-works/pi-server`、TypeScript、jiti、Node 类型以及开发用 Pi SDK 列入开发依赖（`package.json:40–49`、`src/paths.ts:1–18`、`index.ts:1–7`）。

## 正确性

本轮修复状态：C1、C2、C3 已修复。

### 中

- **缓存键截断会制造跨会话碰撞**  
  文件：\`src/request-payload.ts:9–16\`。  
  问题说明：\`clampPromptCacheKey\` 对调用方提供的任意键按 Unicode 字符截取前 64 个字符。  
  依据：两个仅在第 65 个字符及以后不同的用户配置键会被发送成同一个 \`prompt_cache_key\`，导致不同逻辑会话共享供应商缓存分区。哈希生成的默认会话键目前较短，但该函数也处理外部或持久配置传入的键。  
  修复建议：超长键采用确定性摘要，保留前缀并追加 SHA-256 截断摘要，保证长度限制下仍保持输入区分，并增加碰撞回归测试。

- **Anthropic TTL 修复的遍历范围依赖固定数组形状**  
  文件：\`src/request-payload.ts:157–180, 214–223\`。  
  问题说明：缓存控制只从 \`tools\`、\`system\` 数组以及 \`messages[].content\` 数组读取。  
  依据：请求载荷中的系统内容或消息内容若由宿主或代理表示为字符串、单对象，或包含嵌套容器而非直接 block，函数不会发现其中的 \`cache_control\`，因而不会检测和修复 1h→5m 顺序冲突。请求仍可能被供应商以 400 拒绝，而该路径只对已观察到错误的模型做后续降级。  
  修复建议：按 Pi 实际支持的 Anthropic payload 类型覆盖字符串、单对象和嵌套 content 形态，或复用宿主的规范化遍历，并补充混合内容形态的 TTL 顺序测试。

### 低

- **恢复失败后仍可能把不完整快照作为持久化基线**  
  文件：\`index.ts:1401–1421\`。  
  问题说明：\`flushPersistCacheStats\` 在刷新聚合失败时捕获异常并继续写当前 shard，随后再次刷新也仅记录警告。  
  依据：刷新失败意味着跨进程 epoch 或已落盘分片可能无法读取。此时继续写入当前进程计数，下一次成功聚合可能把该 shard 与旧视图合并，短时间内产生重复或遗漏，且调用方无法从返回值区分“已完成刷新”和“降级写入”。  
  修复建议：将刷新结果作为显式状态返回，在无法读取必要 epoch 或快照时保留待写标记并延迟覆盖，或把本次 flush 标记为不完整并在下一次成功刷新后执行校正，为读失败与并发 reset 场景增加测试。

## 安全

本轮修复状态：S1、S2、S3 已修复。

## 修复记录

| 编号 | 结论 | 修复提交 |
| --- | --- | --- |
| C1 | 已确认。长缓存键改为前缀加摘要，避免截断碰撞，并补充回归测试。 | 见提交 `fix(review-c1): avoid prompt cache key truncation collisions` |
| C2 | 已修复。递归遍历 Anthropic tools/system/messages 的数组、单对象和嵌套 content，并补充 TTL 回归测试。 | `bfe84ec fix(C2): traverse nested Anthropic cache controls` |
| C3 | 已修复。统计刷新失败时设置待持久化状态，跳过未经协调的覆盖式写入，成功刷新后恢复落盘。 | `9603f14 fix(C3): defer stats persistence after failed refresh` |
| S1 | 已修复。模型/provider/API/name 展示统一移除控制字符并限制长度。 | `6655084 fix(S1): sanitize untrusted model metadata in diagnostics` |
| S2 | 已修复。命令错误和原子文件清理日志只输出固定错误类别或错误码。 | `4935039 fix(S2): redact filesystem details from errors` |
| S3 | 已修复。收据绑定规范化目标路径与备份 marker，回滚校验 marker、备份模式和 uid。 | `21f64b1 fix(S3): bind rollback backups to receipts and targets` |

### 中

- **模型元数据未经控制字符清理就进入 UI 通知与诊断文本**  
  文件：\`index.ts:106, 2150–2153, 2167–2170, 2188–2192, 2280–2301\`；\`src/diagnostics.ts:416–451\`。  
  问题说明：供应商和模型 ID、名称等运行时元数据通过 \`modelKey(model)\`、\`model.name\` 等直接插入 \`ctx.ui.notify\` 和诊断字符串。  
  依据：Pi 的模型配置或第三方扩展提供者可携带换行、ANSI 控制字符或终端转义序列。恶意或被篡改的模型元数据可以伪造通知内容、隐藏后续提示，或者污染日志与复制出的修复指令。当前仅做非空判断和字符串拼接，没有长度与控制字符约束。  
  修复建议：显示前统一转义或移除 ASCII 控制字符，限制 provider、model id/name 的展示长度，并对通知文本采用结构化 UI 字段。将同样的清理应用于写入诊断和备份提示的路径文本。

### 低

- **配置修复错误文本可能把本地路径暴露到 Pi UI 或日志**  
  文件：\`src/command.ts:625–631, 739–749, 967–979, 1305–1316\`；\`src/atomic-fs.ts:125–133, 214–223\`。  
  问题说明：修复和回滚失败时直接把底层异常的 \`error.message\` 或 \`String(error)\` 拼入通知，原子文件操作也将清理失败对象传给 \`console.warn\`。  
  依据：Node 文件系统异常通常包含完整目标路径、临时文件名和权限上下文。Pi 日志可能被共享、持久化或上传，完整路径会泄露本机用户名、目录布局及状态文件命名。  
  修复建议：面向用户的错误只保留稳定错误类别和操作建议，将详细异常写入受控 debug 日志并对路径做脱敏；清理异常不要直接输出对象，至少使用错误码和固定操作名。

- **回滚备份文件的信任边界依赖收据格式校验，缺少目标目录绑定检查**  
  文件：\`src/models-json-fix.ts:1607–1609, 2139–2148\`。  
  问题说明：\`receiptBackupPath\` 和 \`prepareModelsJsonRollback\` 根据收据中的 \`backupFile\` 与目标目录拼接路径。收据字段虽限制为 basename 和固定前缀，但没有验证备份文件与当前 \`models.json\` 位于同一受信目录，也没有将收据中的目标路径或文件身份绑定到备份。  
  依据：若状态目录中的收据被替换为另一份合法格式的收据，回滚流程可能读取同目录下另一份合法前缀备份并据其哈希恢复配置。原子恢复会保护目标文件竞态，却不能证明备份属于当前这次修复。  
  修复建议：在收据中记录并校验目标文件的规范路径、设备/inode（或目标前置哈希与事务 ID），并要求备份文件与目标目录、收据创建事务严格绑定。回滚前同时校验备份文件模式和创建者标记。

## 测试结果

- 已执行 \`npm install\`。安装完成，npm 输出一个 \`node-domexception@1.0.0\` 弃用警告。安装过程未保留对 \`package-lock.json\` 的修改。
- 已执行完整 \`npm test\`，命令为 \`node --import jiti/register --test tests/*.test.ts\`。
- 结果为 **442 个测试通过、0 个失败、0 个取消、0 个跳过**，共 95 个测试组，耗时约 71 秒。
- 测试过程中输出了一条预期的故障注入日志，内容是模拟统计分片目录冲突时的 \`EISDIR\` 持久化警告。对应测试仍通过，未影响最终结果。

### 修复轮测试

- C2、C3、S1、S2、S3 全部提交后再次执行完整 \`npm test\`。
- 结果为 **447 个测试通过、0 个失败、0 个取消、0 个跳过**，共 95 个测试组，耗时约 67 秒。
- 输出中的 \`EISDIR\` 统计分片日志仍来自既有故障注入测试，测试结果为通过。

## 总体评价

项目采用单入口扩展加职责拆分模块的结构，Pi 生命周期钩子、请求改写、供应商适配、统计分片和配置修复之间的边界总体清晰。统计刷新、epoch、归档 CAS、原子写入和回滚流程已有较完整的竞态防护，现有测试覆盖面也较广。本轮确认的长缓存键碰撞问题已修复并单独提交。修复轮已覆盖 C2、C3、S1、S2、S3。收据绑定对旧格式收据保留兼容读取，对新生成收据启用目标路径和 ownership marker 校验。完整测试保持通过。

## 最值得先修的前三项

1. **C3 统计刷新失败后的落盘策略**。持续验证跨进程读失败恢复和待持久化状态的重试语义。
2. **S3 收据与备份绑定**。在不同平台和权限模型下验证 marker、备份模式和 uid 校验。
3. **S1 外部元数据清理**。继续将同一安全展示边界覆盖到新增 UI 文本入口。
