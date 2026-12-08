# storage-direct-io-alignment-validator

纯内存的 `O_DIRECT` 对齐校验、隐式 buffered I/O 回退建模和异步完成残留引用分析工具。

目标运行环境为 Node.js `24.16.0`，使用 ESM 和内置 `node:test`，**零第三方依赖**。

## 它解决什么问题

应用以 `O_DIRECT` 读取文件时，用户 buffer 地址、文件 offset 和传输 length 可能只满足部分对齐条件。本工具把这类场景建模为可重复执行的事件计算：

- 判断每个请求是否三项全部满足块对齐，即是否“真正 direct”。
- 切分头部、中间对齐区和页尾/块尾回退段，统计 direct 与 buffered 字节。
- 校验 completion 事件携带的 page 描述符，识别错误页对齐、越界页和回退后引用。
- 处理重复完成、重复提交、孤儿完成、迟到错误和 strict 模式 `EINVAL`。
- 输出错误回退、残留引用、事件审计和恢复动作。
- 通过 JSON 场景和 CLI 直接复现一整组 queue / completion / error 事件。

## 不访问真实设备

本项目是**纯数据模拟器**：

- 不打开目标文件或块设备，不设置真实 `O_DIRECT`。
- 不调用 `read(2)`、`pread(2)`、`io_uring`、AIO 或任何原生 I/O。
- 不分配真实页、不 pin 内存、不访问 `/dev/*`。
- 所有 buffer/offset/page 地址都是普通安全整数，所有事件都是调用方传入的普通对象。
- CLI 只使用 `node:fs/promises.readFile` 读取用户指定的 JSON 场景文件；该文件不是被校验的存储设备。

因此它可以在无 root、无块设备、非 Linux 或 CI 环境中运行，只用于对齐规则回归、教学和事件状态机验证。模型中的内核回退行为是显式近似规则，不替代特定文件系统或内核版本的实现。

## 快速开始

```bash
node --version   # 期望 v24.16.0
npm test
npm run check:text
npm run check:example
```

`npm test` 运行内置 `node:test` 套件；`npm run check:example` 输出示例场景的完整 JSON 报告。

也可以直接运行：

```bash
node bin/direct-io-check.js examples/scenario.json
node bin/direct-io-check.js examples/scenario.json --json
node bin/direct-io-check.js examples/scenario.json --json --fail-on-residual

cat examples/scenario.json | node bin/direct-io-check.js --json

node bin/direct-io-check.js \
  --offset 100 --buffer 4096 --length 1024 \
  --block-size 512 --page-size 4096 \
  --completion '{"id":"cli-request","pages":[4096]}' \
  --json
```

CLI 退出码：

- `0`：场景计算成功。
- `1`：传入 `--fail-on-residual` 且报告中存在残留引用。
- `2`：JSON、参数或场景输入无效。

## 输入场景

推荐使用有序 `events` 流：

```json
{
  "blockSize": 512,
  "pageSize": 4096,
  "strict": false,
  "events": [
    {
      "type": "queue",
      "request": {
        "id": "req-1",
        "offset": 1000,
        "buffer": 4096,
        "length": 1024,
        "blockSize": 512,
        "pageSize": 4096
      }
    },
    {
      "type": "completion",
      "id": "req-1",
      "bytes": 1024,
      "pages": [4096]
    },
    {
      "type": "error",
      "id": "req-2",
      "error": { "code": "EIO", "errno": 5 }
    }
  ]
}
```

也支持按类别组织输入，处理顺序为 `requests`、`queue`、`events`、`completions`、`errors`：

```json
{
  "blockSize": 512,
  "pageSize": 4096,
  "strict": false,
  "queue": [
    { "id": "r1", "offset": 0, "buffer": 4096, "length": 4096 }
  ],
  "completions": [
    { "id": "r1", "bytes": 4096, "pages": [4096] }
  ],
  "errors": [
    { "id": "r2", "error": { "code": "EIO", "errno": 5 } }
  ]
}
```

### 请求字段

| 字段 | 说明 |
| --- | --- |
| `id` | 请求唯一标识；队列按它关联提交、完成和错误。 |
| `offset` | 文件偏移，字节，非负安全整数。 |
| `buffer` | 用户态 buffer 的数值地址；模拟地址而非真实指针。 |
| `length` | 传输长度，必须大于 0。 |
| `blockSize` | Direct I/O 逻辑块对齐单位，必须是 2 的幂；默认场景为 `512`。 |
| `pageSize` | 页大小，必须是 2 的幂且是 `blockSize` 的倍数；默认 `4096`。 |
| `strict` | `true` 时任意对齐维度不满足就返回模拟 `EINVAL`，不做隐式回退。 |

请求级 `blockSize`、`pageSize`、`strict` 可覆盖场景级默认值。

### Completion page 格式

`pages` 支持以下元素，便于模拟不同事件序列化形式：

```json
{ "pages": [4096, "8192", { "address": 12288 }, { "pageAddress": 16384 }] }
```

page 地址必须是页对齐的非负安全整数；`bytes` 可选，用于检测短完成或字节数不一致。

## 对齐与回退规则

当前模型采用以下显式规则：

- `offset % blockSize === 0`：文件起点块对齐。
- `length % blockSize === 0`：传输长度按逻辑块对齐。
- `buffer % blockSize === 0`：模拟 buffer 起点可用于块对齐 direct 传输。
- 三项全部满足时 `trulyDirect: true`、`fallback: "none"`。
- offset 未对齐时，到下一个块边界的头部片段标记为 `head_unaligned` bounce 段。
- 传输尾部不足一个块时，尾部片段标记为 `tail_unaligned` bounce 段；若 direct 核心恰好在 page 边界结束，`pageTailBounce` 为 `true`。
- 整个区间落在同一个未对齐块内时，`fallback: "full"`，没有可引用的 direct page。
- buffer 未按 `blockSize` 对齐时，整笔传输不能按该 buffer 建立 direct 引用，模型给出 `REALIGN_BUFFER` 和 `USE_BOUNCE_BUFFER`。
- 非 strict 模式允许模拟内核/文件系统使用 bounce page 或 buffered 路径处理不对齐片段；strict 模式直接产生 `EINVAL`（`errno: 22`）。

段结果同时给出文件区间和 buffer 区间：

```js
segment = {
  mode: 'direct' | 'bounce',
  reason: 'aligned' | 'head_unaligned' | 'tail_unaligned' | 'unaligned_single_block',
  region: 'head' | 'middle' | 'tail' | 'whole',
  fileOffset,
  fileEnd,
  bufferOffset,
  bufferAddress,
  bufferEndAddress,
  length,
  pageTailBounce,
};
```

## 残留引用判定

`isResidualPage(classification, pageAddress)` 返回 `{ residual, reason, pageAddress }`：

| reason | 含义 |
| --- | --- |
| `expected_direct_page` | page 位于分类计算出的允许 direct page 集合中。 |
| `page_descriptor_not_page_aligned` | completion 给的 page 地址本身没有按 `pageSize` 对齐。 |
| `completion_after_fallback` | 请求已整笔回退或被 strict 拒绝，不应再引用 direct page。 |
| `page_outside_buffer` | page 不属于原 buffer 覆盖范围。 |
| `misaligned_page_reference` | page 页对齐且在 buffer 内，但不属于该请求的 direct-core page 集合，通常引用了 bounce/页尾区域。 |
| `stale_duplicate_completion` | 该 page 来自重复 completion，事件已被丢弃，引用为陈旧残留。 |
| `orphan_page_reference` | page 来自未知请求的 completion 事件。 |
| `error_buffer_mismatch` | error 事件携带的 buffer 地址不属于其 id 对应的请求，即错误完成被关联到了另一块 buffer。 |

队列会把每个残留引用写入 `residualReferences`，并追加对应的 `PUT_RESIDUAL_PAGES` 恢复动作。

## 事件状态机

- `submit` / `queue`：先分类；strict 拒绝记录 `reject` 和 `EINVAL` 恢复动作，不进入 inflight。
- 同一 id 已在 inflight 或已完成时，重复提交返回 `accepted: false`，记录 `REQUEUE`。
- 首次 `complete`：校验所有 page，移动到 completed，并记录 completion、残留页和警告。
- 第二次及以后的 completion：返回 `duplicate`；重复事件被丢弃，其携带 page 记录为 `stale_duplicate_completion`。
- 未知 id 的 completion/error：记录 orphan 事件和 `DROP_STALE_COMPLETION`。
- 对 strict 已拒绝请求的 completion：返回 `rejected`，按回退后引用记录残留。
- inflight error：
  - `EINVAL` → `REALIGN_REQUEST` + `RETRY_ALIGNED`。
  - 其他错误（如 `EIO`、`ETIMEDOUT`）→ `REQUEUE`。
- error 事件可携带 `pages` 与 `buffer`（或 `bufferAddress`）审计字段：page 描述符按同一套 `isResidualPage` 规则校验；buffer 地址与请求注册地址不一致时记录 `error_buffer_mismatch` 并产生 `PUT_RESIDUAL_PAGES`，确保设备报错不会被静默关联到其他 buffer。inflight 错误若带残留引用，返回状态为 `failed_with_residual`。
- 完成后的迟到 error：按重复/陈旧事件处理，记录 `DROP_STALE_COMPLETION`。
- 未知 id 的 error：记为 orphan，其携带的 page/buffer 全部按 `orphan_page_reference` 留痕，绝不静默丢弃。

## API

```js
import {
  classifyRequest,
  isResidualPage,
  DirectIOQueue,
  runScenario,
  analyzeScenario,
  formatTextReport,
} from './lib/index.js';

const classification = classifyRequest({
  id: 'req-1',
  offset: 100,
  buffer: 4096,
  length: 8500,
  blockSize: 512,
  pageSize: 4096,
});

console.log(classification.trulyDirect);
console.log(classification.fallback);
console.log(classification.expectedDirectPages);

const queue = new DirectIOQueue({ blockSize: 512, pageSize: 4096 });
queue.submit({ id: 'req-1', offset: 0, buffer: 4096, length: 4096 });
queue.complete({ id: 'req-1', pages: [4096] });
const report = queue.getReport();

const scenarioReport = analyzeScenario({
  blockSize: 512,
  queue: [{ id: 'r1', offset: 0, buffer: 4096, length: 4096 }],
  completions: [{ id: 'r1', pages: [4096] }],
});
```

`runScenario(input)` 返回 `{ report, queue, scenario, submissionResults, eventResults }`；
`analyzeScenario(input)` 直接返回带 `summary`、`fallbacks` 和 `recoveryPlan` 的报告。

## 报告结构

- `summary`：提交、受理、真正 direct、回退、strict 拒绝、完成、残留完成、失败、重复、孤儿、残留引用和待处理计数。
- `classifications`：每次提交的完整对齐分类。
- `requests`：已完成或失败状态的请求摘要。
- `fallbacks`：隐式回退、strict `EINVAL` 和运行时错误清单。
- `residualReferences`：`target`、`pageAddress`、`reason`、事件序号和上下文。
- `recoveryActions`：状态机执行过程中产生的有序动作日志。
- `recoveryPlan`：按动作聚合的目标/原因，以及请求分类建议。
- `events`：带单调 `seq` 的 queue、completion、error、reject、orphan 和 duplicate 审计事件。

示例场景的预期汇总为：受理 `6`、真正 direct `3`、回退 `3`、strict 拒绝 `1`、完成 `5`、失败 `2`、重复事件 `2`、孤儿事件 `2`、残留引用 `6`。

## 恢复动作代码

| 代码 | 触发场景与建议 |
| --- | --- |
| `REALIGN_REQUEST` | offset 或 length 未按块对齐；将文件偏移和长度调整到 `blockSize` 边界。 |
| `REALIGN_BUFFER` | 用户 buffer 地址未按块对齐；重新分配或移动到对齐地址。 |
| `USE_BOUNCE_BUFFER` | 无法直接使用原 buffer 时，使用对齐 bounce buffer 中转头尾片段。 |
| `RETRY_ALIGNED` | strict 模式收到模拟 `EINVAL` 后，用对齐参数重试。 |
| `PUT_RESIDUAL_PAGES` | completion 引用了不应继续持有的错误/陈旧 page，应释放或解除引用。 |
| `DROP_STALE_COMPLETION` | 丢弃重复 completion、迟到 error、孤儿事件或对已拒绝请求的完成。 |
| `REQUEUE` | 运行时错误或重复提交需要把请求重新放入队列。 |

## 测试

```bash
npm test
# 或
node --test
```

当前共 `56` 个 `node:test` 用例，覆盖：

- 全对齐、头部回退、尾部页边界、跨多页、单块全回退、buffer 块对齐但非页对齐。
- buffer 未对齐、offset/length 组合违规、strict `EINVAL`、`blockSize === pageSize`、超过 32 位地址和非法输入。
- 正常完成、bounce/页尾残留、非页对齐描述符、越界页、全回退引用。
- 重复完成、重复页描述符、孤儿完成/错误、strict 拒绝后完成、迟到错误、`EIO`/`EINVAL` 恢复和重复提交。
- JSON 场景端到端汇总、CLI JSON/文本输出、单请求参数、退出码和帮助信息。
- error 事件携带外块 buffer/错误 page 时的 `error_buffer_mismatch`、orphan error 留痕、迟到错误陈旧引用。
- 大安全整数下 `isPowerOfTwo` 的精确判定（无浮点误差）。
- `examples/stress-scenario.json` 混合 4K/16K 页面大小、不同 offset 与队列深度、成功/失败/重复/孤儿事件交错时的全序可追溯性和重复执行确定性。
- `test/performance.test.js` 以 2 万请求 / 4.3 万事件验证单事件处理耗时与 64 MiB 保留堆预算（`npm test` 通过 `--expose-gc` 测量真实驻留内存）。

## 目录

```text
package.json
README.md
bin/direct-io-check.js       # JSON/stdio/flags CLI
examples/scenario.json       # 覆盖全部主要状态的示例事件流
examples/stress-scenario.json # 混合页面大小/偏移/队列深度的交错压力审计场景
lib/alignment.js             # 对齐数学、段切分、page 残留判定
lib/engine.js                # DirectIOQueue 状态机与 runSimulation
lib/scenario.js              # 场景归一化和批量驱动
lib/report.js                # 汇总、回退清单、恢复计划和文本报告
lib/index.js                 # 公共 ESM 出口
test/alignment.test.js       # 对齐边界与残留页测试
test/engine.test.js          # 队列、完成、错误和幂等测试
test/scenario.test.js        # 场景聚合测试
test/cli.test.js             # 子进程 CLI 测试
test/performance.test.js     # 大规模交错负载的延迟与内存预算测试
```
