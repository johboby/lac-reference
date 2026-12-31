# LAC 参考实现（P0–P5 · v1.13）

**在线阅读**：[GitHub](https://github.com/johboby/lac-reference) ｜ [Gitee](https://gitee.com/deepcy/lac-reference) ｜ [GitCode](https://gitcode.com/a313136031/lac-reference)
**详细文档**：[docs/index.md](docs/index.md)

![GitHub](https://img.shields.io/badge/GitHub-johboby-181717?logo=github) ![Gitee](https://img.shields.io/badge/Gitee-deepcy-C71D23?logo=gitee) ![GitCode](https://img.shields.io/badge/GitCode-a313136031-0096FF) ![License](https://img.shields.io/badge/License-MIT-green)


《LAC — Layers as Code AI 原生图像编辑技术规格 v1.0》的可运行参考实现。
定位不是「复刻 Photoshop」，而是把规格里的四条原则与 §17 不变量用最短、可审计的代码验证清楚：

> 源是语义，不是像素；操作是纯函数，不是手势；验证靠测量，不靠人眼；PSD 是出口，不是仓库。

**Node.js ≥ 20**，核心零依赖（仅 `ag-psd`、`sharp` 两个选型库用于 P1/P3 目标，PDF 用内置 `zlib` 自写确定性写出器）。

```bash
cd lac
npm run demo        # v4 主演示：决策面 / 适配器广度 / 印刷级 / 探针精度
npm run demo:p0     # P0 全链路：op → render → probe → pass/fail
npm run demo:p2     # P1–P4：规划 → PSD 双向 → 一稿四出 → 闸门/缓存
npm run demo:p5     # P5：并行 DAG / timeline / WebP / 批处理 / 品牌套件 / 模板库
npm test            # 十五套独立验收：164 组断言（§17 不变量 + 属性测试 + 实证闭环）
npm run audit       # 独立证据复核：盘上证据 ↔ 合规表 ↔ 声明哈希 ↔ 规格覆盖
npm run doctor      # 落地体检：核心链路 / 25 目标降级矩阵 / 跨环境复现前提
npm run build:run -- --ir <file> --tokens <file> --out <dir>  # 接入自己的设计
```

当前状态：`demo:p0` 31/31、`demo:p2` 34/34、`demo:p5` 25/25、`demo` 55/55；
`npm test` 15 套 / 164 组断言全部通过（4 条主演示另计 145 项检查），
`serve:smoke` 14/14 项真实 HTTP 契约全过。连跑两轮数字一致。

运行期依赖：`ag-psd`（PSD 双向）、`sharp`（WebP/AVIF/TIFF/SVG 校验）、
`python3 + fontTools`（动态字体子集）、`python-pptx / PyMuPDF / scikit-image`（外部独立校验）、
`ghostscript`（PDF 预检 + 真实 RIP 像素比对）、`playwright + Chromium`（真实浏览器/播放器冒烟）、
`lottie-web`（svg / canvas / 移动端三上下文冒烟）、`LibreOffice Impress`（真实打开 PPTX）、
`Pillow ImageCms / lcms`（交付 ICC 的 A2B0 转换实证）、
`OpenCV(OpenEXR) / ImageMagick(OpenEXR 2.5.7)`（EXR 真实解码）。
除 `ag-psd` 外均为可选，缺失时对应能力降级并留痕，不影响核心链路。

## 五分钟落地（部署与接入）

### 1. 干净机器起跑

```bash
npm ci                 # 运行期只有 ag-psd / sharp / lottie-web
npm run doctor          # 环境体检：核心链路能不能跑、25 目标哪些会降级
npm test                # 15 套独立验收
npm run demo            # 重建完整交付包（25 目标 + 全部真实工具链冒烟）
npm run audit           # 从盘上证据重建总账与规格覆盖结论
```

`npm run doctor` 是部署第一步：它检查 Node ≥ 20、依赖锁、7 份构建期资产、引擎指纹是否稳定，
以及**源码指纹与交付包是否一致**。最后一项很关键——源码一改，`ENGINE_VERSION` 就变，
旧交付包的 `manifest.engineVersion` 会失配，此时 doctor 直接提示 `npm run demo` 重新导出，
而不是让缓存与复现声明悄悄失效。`doctor --json` 可直接喂给部署脚本；
`doctor --simulate=bare` 模拟"只跑了 npm ci"的最小环境，用来验证降级矩阵不撒谎。

`.github/workflows/ci.yml` 与 `scripts/ci-local.sh` 是同一套顺序的 CI 与本地等价脚本：
`npm ci → test → demos → audit → doctor → 外部输入构建`。CI 里显式断言
bare 环境必须如实报出 `requiresExternal / withSmokeDegraded / withGracefulDegrade`，
否则"全绿"只是因为本机恰好装齐了工具。

### 2. 接入你自己的设计（不再只能跑 fixtures）

```bash
npm run build:run -- \
  --ir examples/quickstart/project.ir.json \
  --tokens examples/quickstart/tokens.json \
  --set brand-a/light \
  --out build/mine
```

`cli/lac-build.js` 与 demo 走**完全相同**的 `exportBundle` 编排（编译期闸门 → 计划 → 缓存 →
渲染 → 复现 → 证据 → 总账 → 规格覆盖），只是输入换成调用方的文件。
`examples/quickstart/` 是一份刻意与 fixtures 不同的样例：320×180 画布、中文标题、
不同品牌色、30fps/8 帧 timeline、新语义路径与锁。实测它一次产出 25 目标、
13 份盘上证据、6 对声明哈希复算，证据总账与规格覆盖自检全过——
证明链路不是只对固定样例有效。

| 参数 | 说明 |
|---|---|
| `--ir <file>` | 语义图 JSON，过 `schema/ir.schema.json` + `assertIR` 编译期校验 |
| `--tokens <file>` | DTCG 令牌层 JSON（`base/brand/mode/modifier/component`），默认 `fixtures/tokens.json` |
| `--set <tokenSet>` | 如 `brand-a/light`，默认取 IR 的 `tokenSet`；语法在编译期校验 |
| `--out <dir>` | 交付目录，默认清空重建（`--no-wipe` 可复用） |
| `--targets <a,b>` | 只出指定扩展目标，默认全部 17 个 extra 目标 |
| `--no-smoke` | 关闭真实工具链冒烟，最小环境 / CI 快速路径 |
| `--no-wipe` | 不清空目录，复用 `.cache/` 与 `events.ndjson`；交付文件仍按清单重建 |
| `--json` | 只输出 `lac/build-summary` 结构化摘要 |

**部分交付包**：`--targets` 只出子集时，`build-summary.partial=true`，
`evidenceLedger` 与 `specCoverage` 按 `manifest.targets` 自动收缩范围——
章节证据引用按"归属目标是否选中"过滤、`outOfScopeEvidence` 如实列出；
阈值放宽的只有"全包清单规模"，盘上证据的真实性/通过率/哈希复算/合规不升级一律不放松。
`npm run audit <部分包目录>` 自动识别同一范围并用同一套闸门复核。
范围声明必须显式且与 `manifest.targets` 一致、小于 20 个目标，
所以全量包不能借 `partial` 蒙混，部分包也不会被误判为"证据不足"。

**`--no-wipe` 的陈留证据**：复用缓存目录时，交付文件清单（54 个已知文件/子目录）
会先被清掉，只保留 `.cache/` 与追加式 `events.ndjson`；清理数量记在
`build-summary.delivery.staleRemoved`。否则上一次 25 目标的 `*-check.json` 会留在
本次 9 目标的目录里，让"部分包自检"把陈留证据错当成本次实证。
`ledger-declared-hashes-reconcile` 另加孤儿检测：交付字节存在但对应 check 缺失即判红。

**令牌层缺失**：`--set brand-a/dark` 而令牌文件只有 `base/light/component` 时不再静默跳过，
`build-summary.warnings` 明确列出 `missingLayers`/`criticalMissing`，控制台同步提示，
渲染按 `base → 现存层` 合并，不会凭空造色。

输入要点：`nodes` 以 ID 为键、`order` 为合成顺序；`path` 语义路径以 `/` 开头且唯一；
`locks`/`annotations` 是顶层集合，不进 `nodes`；`$ref` 必须在选定 tokenSet 下可解析；
`canvas` 宽高任意（EXR / Lottie / PPTX / 决策面的实证工具均按真实尺寸校验，不写死样例尺寸）；
`timeline` 可选，给了就要 `fps`/`frames`/合法 `keyframes`。
产出目录结构与 `deliver/2026-12-24_v4/` 一致，另加 `build-summary.json`。

### 3. 最小环境的降级矩阵

`doctor --simulate=bare` 的实测结果：25 目标里 23 ready、2 需外部工具、
3 实证降级、2 优雅降级，**核心链路仍可跑**。

| 缺失 | 影响 | 装什么 |
|---|---|---|
| ghostscript | `print` 目标需外部工具；`PDF/X` 结构候选仍产出 | `apt install ghostscript` |
| python-pptx / PyMuPDF / scikit-image | `validate` 目标需外部工具 | `pip install python-pptx PyMuPDF scikit-image` |
| playwright + Chromium | 决策面 / Lottie 的**真实浏览器冒烟**标 skipped | `pip install playwright && playwright install chromium` |
| fontTools | pdfx4 / pdfx1a 降级到确定性 CID 字体池（覆盖率=1，仅带警告） | `pip install fonttools` |
| OpenCV / ImageMagick | EXR 的**真实解码实证**标 skipped，EXR 文件本身照常产出 | `apt install imagemagick` / `pip install opencv-python-headless` |
| veraPDF / Acrobat preflight | 两档 PDF/X 一律 `not-claimed`，不因其他校验通过而升级 | 需在 CI 注入 `registerPdfxValidator` |

设计原则：**工具缺失影响的是"实证强度"，不是主交付字节**；降级一律留痕，
观测证据留在 `observations.json`，不污染 `report.json` / `manifest.json` 的确定性。

### 4. 性能与体积基线（本机实测，供容量规划参考）

| 项 | 实测 |
|---|---|
| `npm test`（15 套 / 164 组断言） | ~71 s |
| `npm run demo`（25 目标 + 8 类真实冒烟） | ~99 s |
| `npm run audit` / `npm run doctor` | ~8 s / ~7 s |
| 通用构建（外部输入、全冒烟、320×180） | ~33 s |
| 通用构建（`--no-smoke` + 自检） | ~12 s |
| 部分包（9–11 目标 + 自检 + 变异） | ~4 s |
| 服务冒烟（14 项真实 HTTP 契约 + 一次 10 目标构建） | ~30 s |
| 交付包 | 55 文件 / ~1.24 MiB |

本轮把规格覆盖的源码静态提取做了进程内 memo，通用构建自检从 **75 s 降到 11.6 s**
（约 6.5×），源码集合在单次进程内不变，缓存不改变任何结论（有独立断言复核）。

### 5. 故障排查

- `doctor-delivery-fingerprint-matches` 失败 → 源码已改，跑 `npm run demo` 重新导出即可。
- 构建报 `导出被闸门阻断` → 看 `report.json` 的 `gates.planTime`，编译期错误会列出具体 gate。
- 交付包 `evidence-ledger` 与复核不一致 → 交付字节被改过，重跑 `npm run demo && npm run audit`。
- 中文不显示 → 检查 `core/render/glyphs.json` 与 `font-subset.ttf` 是否随包交付；
  doctor 的 `doctor-core-assets` 会直接列缺失文件。
- 冒烟大量 `skipped` → 不是失败，是外部工具没装；用 `doctor` 看清缺什么，按上表安装。

## 成品：可部署的 LAC 服务（v1.13）

前几版交付的是**可复用的引擎与验收链路**；这一版把它包成能直接起、能被别的系统调用的服务。
零第三方依赖，只用 Node 内置 `http` / `child_process`，不动原有任何确定性交付字节。

### 一键启动

```bash
./scripts/start-server.sh         # 等价 npm run serve；首次自动 npm ci
# 打开 http://127.0.0.1:8787/   控制台（提交构建 / 轮询状态 / 看日志 / 下载 ZIP）
curl -s http://127.0.0.1:8787/health
```

对外部署必须显式开鉴权，否则服务拒绝非 loopback 监听：

```bash
LAC_TOKEN='your-secret' LAC_HOST=0.0.0.0 LAC_PORT=8787 npm run serve
```

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `LAC_TOKEN` | 空 | 设置后 `/api/*` 需 `Authorization: Bearer <token>`；未设置时仅回环可访问 |
| `LAC_HOST` | `127.0.0.1` | 非回环时必须同时设置 `LAC_TOKEN`，启动即校验 |
| `LAC_PORT` | `8787` | 监听端口 |
| `LAC_WORK_DIR` | `server/.work/` | 任务工作目录，所有输出强制落在此目录内 |
| `LAC_CONCURRENCY` | `2` | 并发构建数，超出进有界队列（满则 429） |
| `LAC_TIMEOUT_MS` | `600000` | 单任务超时，超时 SIGTERM 终止并留痕 |

### HTTP 接口

| 方法 / 路径 | 说明 |
|---|---|
| `GET /` · `/console` | 内置单文件控制台（提交、轮询、日志、ZIP 下载全部走真实 API） |
| `GET /health` | 引擎指纹 / 鉴权模式 / 队列统计，无需鉴权 |
| `GET /api/targets` | 17 个扩展目标白名单 |
| `POST /api/tasks` | 提交构建 → `202` + `Location`；body 见下 |
| `GET /api/tasks` | 任务列表 + 统计 |
| `GET /api/tasks/:id` | 状态 / 输入摘要 / `build-summary` / 下载链接 |
| `GET /api/tasks/:id/log` | 构建日志（有界 400 行） |
| `GET /api/tasks/:id/bundle.zip` | 交付包 ZIP（确定性 `zipStore`，未完成返回 409） |

```bash
curl -X POST http://127.0.0.1:8787/api/tasks \
  -H 'Authorization: Bearer your-secret' -H 'Content-Type: application/json' \
  -d '{"ir": <语义图 JSON>, "outName": "my-poster",
       "targets": ["pptx","exr","semantics"], "smoke": false}'
# → 202 {"id": "t...", "state": "queued", "poll": "/api/tasks/t..."}
curl -H 'Authorization: Bearer your-secret' http://127.0.0.1:8787/api/tasks/<id>
curl -H 'Authorization: Bearer your-secret' -o bundle.zip \
     http://127.0.0.1:8787/api/tasks/<id>/bundle.zip
```

`ir` 必填（语义图对象），`tokens` 可选（默认随包 DTCG 层），
`tokenSet` / `targets` / `smoke` / `noWipe` / `outName` 均按与 CLI 相同的白名单校验。
请求体上限 2 MiB；`outName` 只允许字母数字/下划线/连字符，
且拼出的 `outDir` 必须在 `LAC_WORK_DIR` 之下——目录穿越在编译期就被拒绝。
ZIP 下载有单文件 8 MiB / 总量 32 MiB / 200 文件上限，并跳过 `.cache` 等隐藏目录。

### 它是怎么保证「不是玩具」的

- 服务层核心（`server/core.js`）是纯函数 + 无 I/O 状态机：鉴权用恒定时间比较，
  请求校验、CLI 参数拼装、路由解析、有界并发队列、ZIP 打包都能独立断言，
  **第 15 套验收**覆盖它们，并在进程内 `listen(0)` 跑真实 HTTP 契约（health / 401 / 控制台 / 400 / 404）。
- `npm run serve:smoke` 是真实 TCP 冒烟（非 mock），**14/14 项**：Bearer 无/错/正确、
  控制台脚本、目标清单、四类坏请求、提交 202、轮询到 done、
  任务摘要自检通过、日志接口、ZIP 下载并用 `unzipStore` 独立解包并核对
  `manifest.json` / `build-summary.json` / `evidence-ledger.json` / `spec-coverage.json`。
- CI 里另起一个带 token 的服务进程，用 curl 验证启动 / health / 401 / 控制台 200，
  再跑 `serve:smoke` 并断言证据全绿；`scripts/ci-local.sh` 是同序本地等价脚本。

### 成品仍不声称的部分

服务化解决的是**接入、鉴权、并发、可观测、下载**，不是模型能力：
真实 LLM/VLM/生成模型、veraPDF、真实 PowerPoint/Figma、官方 CMYK ICC 依旧缺外部服务本身。
服务里提交的任务走的仍是确定性 stub 与结构候选，合规表照旧 `not-claimed`。
换句话说：现在可以把它部署给别人调用，但别人调用得到的仍是「参考实现的能力边界」，
不是一套商业级 AI 设计工具。

**运行态边界**：任务队列是进程内状态，`health` 显式返回 `taskPersistence: in-memory`。
服务重启后任务列表与日志不保留，需重新提交；已落盘的交付目录不受影响，仍可直接取用或
`npm run audit <目录>` 复核。数值型环境变量（`LAC_PORT` / `LAC_CONCURRENCY` /
`LAC_TIMEOUT_MS`）在启动时校验为合法整数，非法值直接报错退出，不会退化成 `NaN`
导致队列静默卡死。下载 ZIP 用 `lstat` 判定，符号链接与非普通文件一律拒绝打包，
避免 `--no-wipe` 复用目录或自定义 `outName` 时把目录外文件带出去。

## 对标专业设计软件：PSD 交接审计

专业工作流把 PSD 当作身份来源，交接即丢失语义、无法复核「改了什么」。本实现不追求与
Photoshop 功能对等，而是用语义图对准这一结构性缺口：

```bash
npm run handoff        # 产出 build/handoff/ 四份证据
```

`core/semantics/handoff.js` 提供 `semanticHandoff` / `semanticDiff` / `fuzzHandoff`，
从真实 `poster.psd` 重新反编译，验证 XMP 语义契约、9 道闸门、逐路径 disposition
（direct / baked / dropped）、顺序与类型一致性；`semanticDiff` 对两份语义图给出
新增 / 删除 / 字段变更 / 令牌 / timeline / 锁的结构化差异；60 组变异零漏检、合法基线零误伤。

**诚实边界**：PSD 不承载几何、颜色值、令牌引用、锁、注释与非破坏调整参数，
ag-psd 也不重算 composite，因此 `recompile.fromPsd` 恒为 `false`——不声称能从 PSD
重建完整 IR。能做的是在 `irHash` 与本地语义源一致时复用本地源再编译，
并由 `handoff-no-silent-recompile` 闸门守住这条界线。

| 维度 | Photoshop 工作流 | LAC 语义工作流 |
|---|---|---|
| 身份来源 | PSD 文件本身 | 语义图（PSD 仅为导出目标） |
| 交接 | 图层名 / 手工标注，易失控 | `lac:/路径#类型` + XMP 契约，可断言 |
| 改动复核 | 历史面板 / 人眼比对 | `semanticDiff` 结构化差异 |
| 跨格式一致性 | 逐格式手工导出 | 一次编译 25 目标 |
| 确定性 / 审计 | 无原生保证 | 引擎指纹 + 证据总账 + 哈希复算 |

## 源码落地审计

```bash
npm run audit:source     # 产出 build/source-audit.json
```

针对源码里容易出现的「写了检查但恒真」「运行时产物污染指纹」「递归错误被吞掉」
等结构性问题做可复算验证：恒真闸门静态扫描（未标注的 `pass: true` 一律判红）、
ZIP 递归错误传播与限额在读入内存前生效、任务时间戳与耗时真实、引擎指纹在写入
`server/.work/` 运行时文件前后一致且覆盖 `server/` 与 `scripts/`、`--out` 五类危险
目录全部拒绝清空、UI / 印刷 / 视频安全区 / 交接闸门的变异检出力。CI 独立一步。

`core/version.js` 的 `sourceFingerprint` 只吃随包交付的源码目录；隐藏目录与
`build / deliver / cache / node_modules` 一律排除，避免服务跑过一次指纹就变。

## 落地页与事实核查

`LAC落地页.html` 随包交付，科研极简主题，单文件零外部依赖，可直接浏览器打开或打印为 A4。
页面里的每个数字、命令与状态都能从盘上真实产物复算，不是手写文案：

```bash
npm run landing:audit            # 产出 build/landing-facts.json
npm run landing:audit -- --page /path/to/deployed.html   # 核查部署副本
```

核查脚本从 `package.json`、`core/version.js`、交付 `manifest/spec-coverage/compliance-table/
semantic-matrix/observations`、`evidenceLedger` 实算、`fuzzSpecCoverage`、四条 cli 的
`check()` 数、`cli/lac-doctor.js` 的 ASSETS、`server/core.js` 的白名单等来源取值，
逐项比对页面声明（61 项；存在部署副本时增加一致性检查为 62 项），并反向禁止已知的夸大表述。
注入变异（改错目标数、改错交付规模、写成裸端口 URL）会被多项闸门同时检出，
恢复后回到全绿。CI 里 `Landing page fact audit` 是独立一步。

**一个真实发现**：引擎指纹由 `core/version.js` 遍历 `tools/` 下 `.js/.py` 的字节哈希算出，
所以往 `tools/` 里新增任何脚本都会改变指纹，页面里写死的完整指纹随即过期。
核查脚本因此放在 `scripts/`（不计入源码指纹），并动态 import `ENGINE_VERSION` 比对——
把"文档不过期"从口头约定变成可执行断言。

## 目录结构（对齐规格 §15）

```
lac/
  schema/          ir.schema.json / op.schema.json / token.schema.json
  core/
    ir/            图模型、语义路径、锁、canonical JSON、JSON Schema 校验子集、tokenSet 语法
    tokens/        DTCG 读写、引用解析（环检测/缓存/复合值内插）、模式合并、逃逸追踪、命名 linter
                   + 2025.10 受控枚举 / token-group 互斥 / com.lac 扩展 / 严格导出
    ops/           纯函数操作引擎、事务、expect 求值与有限自纠
    probes/        12 个确定性探针 + ProbeRunner + vlm.js（可插拔感知探针 / 判定哈希路由）
    log/           追加式日志、快照、回放、分叉
    render/        光栅渲染器 + 零依赖 PNG 编解码 + 1618 字形确定性字模 atlas + color.js（共享颜色工具）
                   + font-subset.ttf / font-subset.json / font-subset.js（CID 字体池与装载）
    generator/     引擎注册表（可注入 render 真实模型接入点）+ modelHash + 生成结果 CAS（A9）
    timeline/      frameIR / 关键帧插值 / 序列帧 / cache_key+frameIndex
    cache/         cache_key → 字节 的内容寻址导出缓存
    atomic.js      确定性原子写（pid + 进程内序号临时名，零随机源）
    validation/    external.js（外部工具链校验层）+ icc.js（确定性 ICC v2.3 配置生成与预检）
    version.js     engineVersion：依赖锁（取 package-lock）+ 源码指纹；runtimeProbe 为本机工具观测
  orchestrate/
    planner/       意图/批注 → 计划 DAG、锁过滤、expect 推导、干跑、计划卡编辑
                   + compile.js（编译期校验唯一入口，规则式与 provider 共用）
                   + provider.js（可插拔规划器契约 / 留痕回退）
    executor/      DAG 分层、真并行 Promise.all、冲突检测回退、稳定顺序提交日志
    checkpoints/   风险矩阵、交互协议、异步审批队列、品味档案、变体网格、VLM 判定记录
                   + resolution.js（决议 JSON 校验 → 六类落地 → 下一轮规划）
                   + audit.js（观测留痕 → 审批项 seq 关联 → 审计时间线自校验）
    batch/         确定性批处理、品牌套件、模板库与 $slot 实例化
  adapters/
    raster/        PNG + WebP；能力集、导出计划、cache_key、GateReport
    psd/           ag-psd 写出 + 反编译报告 + XMP 语义契约
    svg/           语义图层 SVG + 静态帧一致性校验
    pdf/           零依赖确定性 PDF 1.4 写出器（固定元数据 /ID、ExtGState 透明度）
                   + 1-bit 字模 ImageMask / 按 IR order 交错的烘焙层
                   + x4.js（PDF/X-4 结构候选：ICC OutputIntent / 实时透明度 / 结构预检）
                   + x1a.js（PDF/X-1a 结构候选：CMYK ICC / 去透明 / 21 项预检）
                   + subset.js（按交付文本动态切字体子集：内容寻址 CAS + 优雅降级）
    css/           tokens.css / tailwind.config.js / colors.xml / LACColors.swift
    tokens/        W3C DTCG 树 + tokens.css
    pptx/          确定性 OOXML zip + theme1.xml 品牌色注入
    lottie/        timeline → Lottie JSON（字模轮廓 chars / 双渲染器契约）；TIFF / AVIF / ICO 编码
                   + glyphs.js（1618 字形 atlas → 确定性 Lottie sh 轮廓）
    ui/            六个决策面单页 HTML（真实数据驱动、可导出决议）
    exr/           OpenEXR 1.7 单分区 scanline（NO_COMPRESSION / FLOAT RGBA）
    figma/        Figma 插件桥（确定性脚本 + 节点树 + 10 项预检）
    sketch/        .sketch 结构候选（确定性 ZIP store + 语义路径图层 + 9 项预检）
    bridge/        AE ExtendScript / Premiere xmeml 桥（8 项预检 + 跨目标数值同源）
    print/         CMYK 总墨量/色域/出血 linter + ghostscript PDF/X 校验
                   + validator.js（可插拔 PDF/X 校验器 + 平台合规表）
    bundle/        导出包编排：计划 → 闸门 → 渲染 → 复现 → 反编译 → manifest/report
  core/semantics/  语义守恒矩阵（路径 × 目标）+ 6 道不变量 + 变异属性测试
  core/spec/       规格覆盖矩阵（章节 → 闸门 → 断言 → 证据）+ 10 道闸门 + 变异属性测试
  core/evidence/   交付证据总账（盘上证据 ↔ 合规表 ↔ 声明哈希复算）
  gates/           plan-time / post-render 分层闸门 + IR linter
  server/          HTTP 服务成品：core.js（纯函数 + 任务队列）/ lac-server.js（HTTP 壳）
                   console.html（内置控制台）
  tools/server_smoke.js  真实 TCP 服务冒烟（14 项契约）
  cli/             lac.js(P0) / lac-v2.js(P1–P4) / lac-v3.js(P5) / lac-v4.js(v4)
                   lac-audit.js（独立证据复核 CLI：npm run audit）
                   lac-build.js（通用构建入口：外部 IR/tokens → 交付包）
                   lac-doctor.js（落地体检 CLI：npm run doctor）
  test/            verify.js（十五套独立验收，164 组断言）
  examples/quickstart/  外部输入接入样例（320×180 / 中文 / 新品牌色 / 30fps）
  .github/workflows/    CI：干净机器 → 体检 → 验收 → demo → 审计 → 外部输入构建
  scripts/ci-local.sh   与 CI 同序的本地等价脚本
  fixtures/        tokens / project.ir / project.timeline / plan / plan-parallel / templates
                   + style-dictionary-matrix.json（SD 5.8.1 四平台实测矩阵）
  tools/           lac_font.py（字体工具公共模块：确定性 Options / 字符集池）
                   build-glyphs.py（字体 → 确定性位图 atlas）
                   build-font-subset.py（TrueType → 确定性 CID 字体池）
                   subset-font.py（按交付字符集动态切确定性子集）
                   external_validate.py（python-pptx / PyMuPDF / skimage 独立复验）
                   fuzz-parallel.js（并行 DAG 交织 + 全目标字节级复现属性测试）
                   fuzz-compile.js（编译期变异属性测试：14 类违规随机组合）
                   fuzz-model.js（模型权重 → modelHash/cache_key/CAS/像素 级联失效属性测试）
                   ui-smoke.js（决策面 HTML 客户端脚本最小 DOM 冒烟）
                   browser_smoke.py / browser-smoke.js（真实 Chromium 冒烟）
                   lottie_smoke.py / lottie-smoke.js（真实 lottie-web svg/canvas/移动端播放 + 关键帧数值比对）
                   rip_smoke.py / rip-smoke.js（真实 gs RIP 逐像素比对，含 X-4 / X-1a 候选与 CMYK 往返）
                   office_smoke.py / office-smoke.js（真实 LibreOffice Impress 打开 PPTX）
                   bridge_smoke.py / bridge-smoke.js（zipfile / ElementTree / node --check 独立复验）
                   icc_smoke.py / icc-smoke.js（交付 ICC 的 lcms + gs ICCBased 实证）
                   exr_smoke.py / exr-smoke.js（OpenCV / ImageMagick 真实解码 EXR）
                   figma_smoke.py / figma-smoke.js（node --check + 节点树与 IR 数值比对）
  assets/          CAS 内容寻址资源
  deliver/         导出包（运行 demo 生成）
```

## 链路与规格章节对应

| 阶段 | 覆盖规格 |
|---|---|
| IR 校验、语义路径、锁 | §5、§17.1/17.3 |
| 令牌引用/环检测/缓存/模式/modifiers/逃逸 | §6、§17.7 |
| 事务、自纠、回滚、expect → 探针 | §7、§8、§17.4/17.5 |
| 追加式日志、快照、回放、分叉 | §9 |
| 规划器、干跑、DAG 并行、检查点、异步队列、品味档案 | §10、§11 |
| 多目标适配器、导出计划、确定性、交付包 | §12、§17.2/17.8 |
| 质量闸门（编译期 / 渲染后） | §13 |
| timeline / 序列帧 / 视频闸门 | §2、§12.2、§13（B4 补强） |
| 批处理、品牌套件、模板库 | §16 P5 |

## 关键实现决策（规格留白处的取舍）

1. **语义路径落在节点 `path` 字段**；`nodes` 以 ID 为键、`order` 为合成顺序（后者为底、前者为顶）。
   `shape` 的矢量路径用 `geometry`，避免与语义路径撞名（A2）。
2. **`locks` / `annotations` 只作为顶层集合**，不进入 `nodes`；渲染器遇到这两类节点直接跳过（A3/不变量 6）。
3. **规范哈希**：所有哈希基于键序排序的 canonical JSON（JCS 实用子集）；`ir_hash = sha256(canonicalize(ir))`。
   `cache_key = hash(ir_hash + token_set_hash + adapter_version + asset_hashes + engine_version + 字体/ICC)`，
   其中 `engineVersion` 含**源码指纹**，代码一改缓存自动失效。
4. **数值口径**：luma / contrast / edge_density 统一 0–1 浮点；`between` 闭区间；坐标为画布像素。
5. **expect 命名**：`region.mean_luma` 作为 `region.stats.mean_luma` 的别名；`region` 语义路径经 `element.bbox` 解析为 rect。
6. **事务与 DAG**：事务边界 = 一个 DAG 节点；同层节点用 `Promise.all` 真并行试算，日志按层内稳定顺序批量提交；
   目标子树相交时自动回退串行；自纠尝试不写日志，失败即上报重规划（A7/B9）。
7. **调整层**：`adjust` 作用于任意路径时在其上方创建非破坏 `adjust` 节点（§7.2 示例语义）。
8. **逃逸字段**放入 `$extensions.lac`（DTCG 标准扩展点），Style Dictionary 可直接消费（A6）。
9. **确定性渲染**：8-bit RGBA、PNG filter=0 / 固定 deflate level、字模 atlas 由构建期脚本生成、
   PDF 固定 `/ID` 与日期、WebP lossless 固定 effort；`generator` 用 seed 驱动整数 LCG 烘焙并标为 `baked`。
10. **P1 反编译契约**：图层名 `lac:/<语义路径>#<节点类型>`，tokenSet / irHash / `$ref` / order / 导出计划写入 XMP；
    报告逐项给出 `restored / approximated / lost`，与导出计划一致（A11）。
11. **闸门分层**：`plan-time gates` 在 `adapter.plan()` 之后、`render()` 之前阻断；`post-render gates` 作为 GateReport（B5）。
12. **决策面**：六个面板由真实 IR / tokens / 日志 / 变体 / 干跑报告驱动，单文件零依赖、无时间戳，
    交互产出 `lac/interaction-resolution` JSON，可回写为 `Interaction`（§11.1–11.3）。
13. **OOXML 确定性**：自写 store 模式 zip，固定 DOS 日期；`theme1.xml` 的 `clrScheme` 由语义令牌解析值注入，
    换主题不需重新编辑 IR。
14. **印刷链路**：`toCmyk` 近似 GCR 换算总墨量；中文文本用构建期字模 atlas 栅格化为 PDF 图像 XObject
    （配 `3 Tr` 不可见文本层保留 ASCII 语义），ghostscript 做解析校验与 `-dPDFX` 转换。
15. **SSIM**：`render.diff` 按 Wang 2004 标准用 11×11 高斯滑窗（σ=1.5、归一化权重、逐像素滑动、
    加权方差无 N−1），返回 `ssim` / `ssim_variant` / `ssim_pixels` / 变化 bbox；
    `color.gamut` 增加 `over_ink_ratio`。
16. **DTCG 2025.10**：受控 `$type` 枚举、token/group 互斥、`$extensions['com.lac']` 反向域名；
    导出时把松散写法归一为结构化 `dimension`/`shadow`。「Style Dictionary 直接转 Swift/Compose/Flutter」
    已降级为「自定义 transform，覆盖度以实测为准」。
17. **闭环能力**：决议 JSON 经 `validateResolution`/`applyResolution` 回写为计划、品味、批注、锁、令牌 patch 与审批，
    未解决批注自动进入下一轮规划；`generator` 用 `modelHash` + CAS 把模型指纹纳入 cache_key / baked / manifest；
    `vlm.js` 提供可注入 provider 与判定哈希回放复用；`tools/fuzz-parallel.js` 做并行 DAG 交织与全目标复现属性测试。
18. **印刷链路研究与透明度保真**：PDF 节点 opacity 以 ExtGState 常量 alpha 表达（不再静默丢失）；
    自生成确定性 ICC v2.3 配置（`acsp` 签名，lcms 可独立打开）+ OutputIntent + `/Group /S /Transparency`
    + XMP 版本键 + Type0/Identity-H/CIDFontType2 全字体嵌入（1618 字形子集 TTF + ToUnicode）构成
    `pdfx4` 结构候选，结构预检 17/17，中文文本层可复制；合规一律 `not-claimed`。
19. **实证闭环**：令牌 patch 驱动重编译 → cache_key 失效 → 新导出；Style Dictionary 5.8.1
    四平台实测矩阵固化，CSS Color 4 默认编译期降级为 hex；引擎权重哈希三层级联失效；
    多进程并发同 outDir/同 cache 原子写；Lottie 贝塞尔缓动求值逐帧对齐 LAC frameParams。
20. **交付字体体积优化**：`pdfx4` 默认按交付实际文本字符集动态切子集（fontTools，与构建期池同 Options），
    内容寻址 CAS 缓存（原子写、哈希自校验、并发安全）；主演示 PDF 从 108968B 降到 8306B（7.6%），
    `pdfx4-check.json` 记录字符覆盖率与体积对比；fontTools 不可用时回退 1618 字形全量池并留痕。
21. **字体路径的一致性闭环**：`fontTools` 版本 + 源字体哈希 + `tools/*.py` 指纹进入 `ENGINE_VERSION`；
    `pdfx4` 的 `cacheKey` 纳入字符集/字体子集哈希/引擎版本，接入 `ExportCache` 与复现性字典；
    体积基线也走缓存，不再每次重渲染；支持同 IR 多语言版本分别切子集。
22. **真闸门化**：`postRenderGates` 的 `font-subset` 由覆盖率与字体哈希实测驱动（不再写死 `pass:true`），
    新增 `font-subset-degradation` 警告级闸门；降级进 `violations` 与 `pdfx4-check.json` 但不阻断导出。
23. **警告级闸门 → 决策面 → 下一轮编译**：`postRenderGates` 把 `warnings` 与 `blockingViolations` 分离；
    警告经 `InteractionQueue.enqueueGateWarnings` 变成非阻塞 approval 交互（幂等去重、AI 不等人），
    决策面显示闸门名与原因并提供「要求修复工具链」；驳回动作由 `applyResolution` 落地为
    `require-dynamic-font-subset` 硬约束，下一轮把降级升级为编译期阻断，人工覆盖仍留痕。
24. **交付报告与观测留痕分离**：`canonicalize` 不再静默产出 `undefined` 非法 JSON；缓存命中返回内容哈希；
    `cacheTrace` / `cacheStats` 从 `report.json` 拆到 `observations.json`，`manifest` / `report` 现纳入
    字节级复现比对（并发属性测试同步收紧）。
25. **诚实的能力声明**：PDF 不声称 PDF/X-1a / PDF/X-4（`pdfxStatus: not-claimed`），补页面五框与 `/Trapped`；
    ghostscript 仅作预检，独立校验器（veraPDF）未安装时明确 `skipped`。
    PPTX 用 `ooxmlAudit` 复验 OPC 部件链；Lottie 用 `lottieAudit` 复验 spec 结构；
    PSD 能力集按 ag-psd 边界降为 RGB / 8-bit / PSD，越界输入编译期报错。
26. **可运行性收口**：补齐缺失模块与构建期资源（1618 字形字模 atlas、CID 字体池、ICC 生成、
    外部独立校验脚本、属性测试、fixtures 与 npm 脚本），四条主演示与 `npm test` 全链路可复现。
    修复 PNG chunk CRC 字节序（CRC32 按大端写入）；外部校验用 skimage 高斯加权 SSIM 与 LAC 自算值
    交叉比对（实测 Δ≈7.2e-5，阈值 0.06）。
27. **降级闸门语义纠偏**：`font-subset` 由「字符集覆盖率 + 字体子集哈希」判定，pool 兜底覆盖率=1 时
    算已覆盖；降级本身只进 `warnings` 与 `violations`，**不阻断导出**。仅当决议落地
    `require-dynamic-font-subset` 硬约束时才升级为编译期阻断。此前降级会连带触发阻断闸门、
    与第 22/23 条的设计相矛盾，现已按「警告 → 决策面 → 下一轮编译」的闭环修正并实证。
28. **观测留痕不参与复现比对**：`fuzzBundle` 对确定性交付文件逐字节比对，同时单独校验
    `observations.json` 的契约结构（kind / cacheTrace / cacheStats / 免责声明），
    并断言 `manifest.json` / `report.json` 不含缓存命中统计，防止观测字段泄漏进主交付。
29. **模型只是提议者，编译器说了算**：`orchestrate/planner/provider.js` 把 LLM / 规则式规划器统一成
    `propose(intent, ctx)` 接口，输出必须过 `compilePlan` 才能进 DAG。编译期拒绝六类问题：违反锁、
    未知操作、不存在的语义路径（含歧义）、NaN / 不可序列化参数、未判定或非确定性的 expect、DAG 环，
    并禁止计划携带 `cacheKey` / `render` 等绕确定性字段。被拒提议留痕后回退内置规则式；
    CI 可设 `plannerFallback: false` 直接抛编译期错误。模型权重/代码指纹只写进计划卡与审计留痕，
    **不进入 cache_key**（与品味同口径）。演示用幻觉 provider 一次触发 6 类违规实证。
30. **观测留痕 → 谁在何时处理 → 可回溯到 seq**：`AuditTrail` 用独立内存 EventLog 记录
    `gate.warning` / `gate.decision`；warning 的 seq 回写审批项，decision 以 `observedSeq` 指回 warning，
    并记录 actor。审计日志**不写 `events.ndjson`、不参与 IR 回放**，时间线只进
    `observations.json` 与决策面附录，避免非确定处理时序污染字节级复现。
31. **决策面从"字符串检查"升级到"真实执行"**：此前 `ui.validate` 只验 HTML 里是否含六个 id，
    实际页面脚本一直有语法错误（script 上下文的 JSON 被 HTML 实体转义、客户端缺 `esc`）却测不出来。
    修复后用 `ui-smoke.js` 的最小 DOM mock 在 vm 中真实执行 `<script>`，覆盖六面板、审计时间线、
    决议协议与无 `Date()/Math.random`；结果写进交付包 `ui-smoke.json`。同时把 `queue.batch`
    的返回值从"累计已解决数"改为"本次解决数"，决议报告不再虚报。
32. **PDF/X 校验器可插拔 + 平台合规表**：`registerPdfxValidator` 允许 CI 注入 veraPDF / Acrobat
    preflight 适配器；无校验器时明确 `skipped`，即使注入的校验器全部通过也**不自动升级
    `pdfxStatus`**，只给 `independently-verified` 建议态。`compliance-table.json` 把各项能力
    按 `verified` / `structural` / `independently-verified` / `not-claimed` 分级摊开，
    含 PDF/X-1a 与 PDF/X-4 两档规范说明，杜绝"结构预检通过 ≈ 声称合规"的含糊表述。
33. **编译器成为默认入口**：把 `compilePlan` 拆到 `orchestrate/planner/compile.js`（避免循环依赖），
    并让 `planFromIntent` 在返回前强制过同一层校验、附上 `compilation` 凭证。这样演示、
    `editPlan`、决议回写后的下一轮规划自动获得"锁 / 路径 / expect / DAG"保证，
    而不是只有显式走 `planWithProvider` 时才有。`compilePlan` 与 `provider.js` 共用同一份实现。
34. **依赖锁不再手抄常量**：此前 `dependencyLock()` 硬编码 `sharp: 'installed'`、
    `ghostscript: 'system'`、`fontTools: '4.69.1'`，与声明"全部可枚举、便于复现"不符
    （实际锁定 sharp 0.35.6）。现从随源码交付的 `package-lock.json` 读取精确版本进
    `ENGINE_VERSION`；本机工具可用性改由 `runtimeProbe()` 真实探测，只写 `observations.json`，
    **不进 cache_key** —— 否则换台机器装没装 gs 都会改变引擎指纹，破坏跨环境字节级复现。
35. **真实浏览器冒烟 + 抓出一个真缺陷**：`browser_smoke.py` 用 playwright 驱动 Chromium 打开
    决策面，验六面板、图片实加载、点击交互、下载决议 JSON 与控制台错误。首跑立刻发现
    **交付包里的 `decision-center.html` 计划卡是空的**：bundle 把 `uiPlan`（UI 适配器计划）
    当 DAG 计划传给了 `ui.render`，而演示里独立渲染的那份 HTML 是对的，
    最小 DOM mock 又允许"无计划节点"通过。修为 `uiDagPlan` 注入后，真实浏览器 10 项全通过。
    浏览器结果属观测留痕，缺省不跑（不影响常规导出耗时）。
36. **编译期变异属性测试**：`fuzz-compile.js` 用 LCG 随机把 14 类违规（违反锁、DAG 环、
    悬空依赖、伪造 cacheKey、歧义路径、不可判定 expect、NaN 参数……）组合注入合法 DAG，
    断言 `compilePlan` 一律拒绝且命中预期违规码、合法基线零误伤。60 组 × 多种子零漏检。
    同时把 `fuzzBundle` 的观测契约收紧：校验 `audit` / `runtimeProbe` 身份，并把主交付文件的
    检查从"字符串包含"改为"结构化键检查"，避免说明文字误报。
37. **真实 Lottie 播放器冒烟 + 抓出三个真缺陷**：此前 `lottieAudit` 全项通过，但把 `poster.json`
    交给真实 `lottie-web` 会抛 `renderFrameError` 直至白屏。根因三处：文本层缺 `t.p` / `t.a` /
    `t.m.a`（播放器 `completeData` 与 `TextAnimatorProperty` 必读）、`fc` 误写成 0–255 而非
    bodymovin 的 0–1 归一化（文字被染白）、缺 `fonts.list` 字体表（`getFontByName` 返回
    undefined）。补齐后 `lottieAudit` 增加 `text-player-contract` / `text-fc-normalized` /
    `text-fonts-registered` 三道闸门；`lottie_smoke.py` 驱动真实 Chromium 播放，验 SVG/path、
    中文文本 DOM、字体表覆盖、无 `renderFrameError`，并逐帧把 matrix 位移与 LAC timeline
    线性插值数值比对（实测轨迹 `[0, 6.667, 13.333, 20, 10, 0]` 完全一致），
    为"跨格式动画不得漂移"提供硬证据而非只看 JSON 里写了关键帧。
38. **生成引擎可注入真实模型 render**：`registerEngine` 现在接受可选 `render(node, w, h)`，
    `generatorPixels` 优先调用它、否则回退内置程序化 lcg stub；新增 `unregisterEngine` 便于
    模型热切换。函数不进 `engineFingerprints` / `ENGINE_VERSION`，模型身份仍由 `weightsHash` 承载。
    `fuzz-model.js` 用由权重派生的确定性 stub 模拟真实模型输出，固定 IR 只变权重，
    实证 `modelHash → assetHashes → cache_key → ExportCache → GeneratorCAS → 像素` 级联失效
    且同权重字节级复现（12 组 × 多种子零违规，测试后完整恢复全局注册表）。
39. **零随机源收口**：四处 `Math.random()` 拼临时文件名改为 `core/atomic.js` 的
    `pid + 进程内单调序号`，并提供 `atomicWrite`（mkdir -p → 临时文件 → rename 覆盖）。
    临时名虽不进交付字节，但概率性碰撞与"核心零随机源"的声称不干净；序号在同进程内唯一。
    `runtimeProbe()` 同时加进程内 memo，避免每次导出都 spawn 一整轮外部命令。
40. **观测契约跟着能力一起收紧**：`fuzzBundle` 新增校验——观测摘要存在时
    `extra.ui.browserSmoke` / `extra.lottie.playerSmoke` 必须自证 `kind`，
    `lottieSmoke` 也纳入主交付文件的保留键结构化检查，防止新观测字段悄悄泄漏进
    `manifest.json` / `report.json`。`dependencyLock().toolsFingerprint` 补齐全部新工具。
41. **真实 RIP 冒烟 + 抓出两个真缺陷**：此前 PDF 结构预检全绿，但用真实 ghostscript 把
    `poster.pdf` 栅格化后发现**中文字形被白色矩形压成碎片、generator 噪声整层消失**。
    根因两处：`cjkBitmap` 把 `node.box` 的 `[x1,y1,x2,y2]` 里的 x2/y2 当成宽高（位图尺寸与
    内容流 `cm` 矩阵不一致），且用 RGB 白底位图承载文本（LAC 渲染里文本是透明叠加，白底会盖住下层）；
    另外 `/Im1` 烘焙图取自**最终画面**却画在内容流开头，后续不透明矢量层把烘焙贡献全盖掉。
    修法：`cjkBitmap` 改为按 box 宽高生成的 1-bit `/ImageMask`（`/Decode [1 0]`，字形位=1
    用 `rg` 填充色绘制、其余天然透明）；新增 `lastBakedIndex` / `bakedComposite`，把 IR order
    截断到最后一个烘焙节点后重渲染出「那一时刻的累积画面」，内容流改为按 order 交错绘制，
    `/Im1` 插在它原本所处的位置。PDF 与 PDF/X-4 写出器共用这套逻辑。
42. **两套"真的打开看看"的实证工具**：`rip_smoke.py` 用 gs `-sDEVICE=png16m -r72` 把 PDF
    画出来，与 `poster_flat.png` 逐像素比对（p90=0、SSIM 0.8958、无白底、34 种颜色保真），
    并顺带复验 PDF/X-4 结构候选（p90=0、SSIM 0.8951）；`office_smoke.py` 让真实
    LibreOffice Impress 打开 `theme.pptx` 转 PDF/PNG，验证页数与 `presentation.xml` 的
    `sldSz` 一致（180×94.5 pt）。残余大差异 60% 集中在 ASCII 可编辑文本带，是 PDF 用
    Helvetica、LAC 用字模 atlas 的**字体差异已知边界**，不是渲染漂移。
43. **观测证据继续隔离在主交付之外**：RIP / 办公软件冒烟摘要挂进已有的
    `extra.print.rip` / `extra.pptx.office` 子树（不新增顶层键，避免 `manifest.extra` 与
    `report.extra` 写盘后键数失配），完整证据写 `observations.json` 的 `extra.rip` /
    `extra.office`，`fuzzBundle` 同步校验四类冒烟证据的 `kind` 身份并把
    `ripSmoke` / `officeSmoke` 纳入保留键结构化检查。冒烟结果**不进主交付报告**。
44. **修掉 npm install 悄悄改写引擎指纹**：全新解压验证时发现同一份源码在
    `npm install` 前后 `ENGINE_VERSION` 不同——`lottie-web` 被同时写进
    `dependencies` 与 `optionalDependencies`，npm 规范化 lock 时会删掉前者里的重复项，
    而 `lockedVersions()` 把声明对象直接 `JSON.stringify` 进指纹，于是"装一次依赖"
    就换了一个引擎指纹，直接破坏跨环境字节级复现的根基。修为依赖只留
    `optionalDependencies`，并对声明对象做键排序规范化；新增独立断言拦截
    `declared` / `optionalDeclared` 交集。实测 npm install 前后指纹一致、lock 零改写。
45. **PDF/X-1a 结构候选落地（20 目标）**：`adapters/pdf/x1a.js` 新增 ISO 15930-4:2001
    结构候选：PDF 1.4 + CMYK OutputIntent + 全画面 `DeviceCMYK` 位图（alpha 全部烘焙）+
    Type0/CIDFontType2 全字体嵌入 + 不可见可搜索文本层 + XMP/Info 版本键 + 五页面框。
    新增 `cmykIccProfile()`（`prtr`/`CMYK`/`XYZ`，lcms 可解析）与 `pdfx1aLinter` 21 项预检，
    明确禁止 `/ExtGState`、`/Group /S /Transparency`、`rg` 操作符、标准 14 字体与 LZW。
    CMYK 换算是把 `print.rgbToCmyk` 抽成单一公式来源后复用，总墨量实测 204.49% < 300%。
    交付包新增 `poster-x1a.pdf` / `pdfx1a-check.json`，一稿多出从 19 → 20 目标。
46. **CMYK ICC 与真实 RIP 的坑**：首版给页面注册了 `/DefaultCMYK` 资源，PDF 1.4 会把
    `DeviceCMYK` 重定向到 ICCBased；自生成近似 ICC 没有 A2B 表，真实 gs 报
    "ICC Link not created" 并输出**全白**。去掉该资源、ICC 只由 OutputIntent 引用后，
    gs RIP 与 LAC 渲染 SSIM 0.9764（去透明后无字体差异），并用 PyMuPDF 提取原始 4 通道
    采样做 GCR 逆变换往返（mean 7.08、p90 7.2，有界）。`rip_smoke.py` 顺带覆盖 X-1a 候选，
    `pdfx1aLinter` 新增 `x1a-no-defaultcmyk-remap` 拦截复发。**仍一律 not-claimed**：
    ICC 无 A2B 表、veraPDF / Acrobat preflight 未运行。
47. **Lottie 字模轮廓 + svg/canvas 双渲染器实证**：`lottie_smoke.py` 扩展出 canvas renderer
    体检后首跑就暴露 `getCharData` 读 `null.length`；补 `chars` 又发现 svg 因
    `usesGlyphs=true` 不再生成 `<text>`，空轮廓让文字整层消失。最终用
    `adapters/lottie/glyphs.js` 把 1618 字形 atlas 的 16×16 位图按行游程转成确定性
    Lottie `sh` 轮廓（unit=100，bodymovin 字体 em 单位），`chars` 按交付字符集生成，
    svg 与 canvas 都改由字模轮廓承载文字，不再依赖浏览器 sans-serif 回退。
    `lottieAudit` 加 `glyph-chars-contract` 闸门；冒烟用截图墨点 + 长轮廓 path 计数证明
    svg 真的画出中文，用无 `renderFrameError` + 逐帧像素变化证明 canvas 真的播放。
48. **canvas renderer 的三个连续契约坑**：`CVTextElement.buildNewText` 用
    `createSizedArray(it.length-1)` 装轮廓、只按 `ty==='sh'` 递增计数，而
    `completeShapes` 会自动给 `gr` 补一个 `tr` ⇒ `it` 里只能放 `sh`，自己再放 `tr`
    会留下 undefined 空洞、`renderInnerContent` 读 `pathArr.length` 抛错；填充色必须放到
    顶层 `fl`（svg 生效），同时 `buildShapeData` 修改自动补的 `tr` 缩放。
    另外紧凑序列化把 `poster.json` 从 838K 压到 101K，字节级确定性不变。

49. **.sketch 与 AE / Premiere 桥落地（22 目标）**：`adapters/sketch/` 产出确定性 ZIP store
    文档（document/meta/user/pages/previews），图层 name 直接取 IR 语义路径、
    `do_objectID = detUUID(语义路径)`；`adapters/bridge/` 产出 AE ExtendScript（ES3、
    显式 `KeyframeInterpolationType.LINEAR`）与 Premiere xmeml（clipitem / 关键帧）。
    两者各配 `9/9` 与 `8/8` 结构预检，并由 `bridge_smoke.py` 用 zipfile / ElementTree /
    `node --check` 独立复验 13 项。新增 `sketch-semantic-path-layers` 与
    `bridge-cross-target-frame-consistency` 两道闸门：前者把语义路径锁进 Sketch 身份，
    后者从 AE 绝对位置减去 box 中心还原成 xmeml 位移、按 fps 对齐帧时间，把
    「两个桥各自对齐 timeline」升级为三方两两对齐的三角证据。
50. **交付 ICC 的 A2B0 真实色彩管理实证**：此前 CMYK ICC 只有 desc/wtpt/cprt，
    `/DefaultCMYK` 会把 DeviceCMYK 重定向到一个没有转换表的 ICCBased，真实 gs 报
    "ICC Link not created" 输出全白（v1.6 靠移除该资源绕开）。本轮正面补上
    `cmykA2B0Tag()`：ICC v2.3 `lut16Type` ('mft2')，4 输入 / 3 输出 / G=5 网格
    (625 CLUT 节点)，节点值用 sRGB 线性化 + 近似矩阵算到 PCS XYZ 并做 16-bit 编码；
    `cmykIccLinter` 扩到 10 项（含 A2B0 标签、表长、字节确定性）。
    `icc_smoke.py` 从**交付的** poster-x1a.pdf 提取 OutputIntent ICC 流，实证
    lcms 可 `buildTransform` 且 gs 显式 ICCBased /N 4 探针不再白屏（8 项）。
    **诚实边界**：CLUT 是 GCR 近似模型而非印刷机特性数据，转换数值有明显偏差，
    只证明转换路径可用，不证明色彩精度、不声称 PDF/X 合规。
51. **移动端播放验证**：`lottie_smoke.py` 增加真实 Chromium 移动上下文
    (390×844 / DPR 2 / is_mobile / has_touch)，验证 svg 加载无 renderFrameError、
    逐帧 DOM 随关键帧变化、tap 后无页面错误。Lottie 冒烟从 13 → 16 项，
    三种上下文（svg / canvas / 移动端）的证据都进 `observations.json`。
52. **并发导出诊断**：排查中抓到两个 demo 进程同时写同一 `outDir`，一个
    `rmSync(OUT)` 清空目录时另一个读到 ENOENT，表现为"lottie-web 0 项 / RIP undefined /
    扩展产物落盘不齐"的假性回归。杀掉残留进程后干净单跑 50/50；
    这不是代码缺陷，但说明验收必须在无并发写同一交付目录的前提下进行。

53. **OpenEXR 1.7 目标落地（23 目标）**：`adapters/exr/` 自写确定性单分区 scanline
    写出器：magic 0x01312f76 / version 2、8 个必需属性、chlist 字母序 A/B/G/R 的
    FLOAT 通道、NO_COMPRESSION 时每 chunk 1 行因而 offset table 恰好 H 个 uint64、
    每 chunk = y:int32 + size:int32 + 四通道各 W 个 float32。像素来自 LAC RGBA8
    (byte/255)，不引入压缩/随机源，`exrAudit` 7 项拦截头/表/chunk 结构漂移。
    实证走 `exr_smoke.py`：OpenCV 的 OpenEXR 后端真实解码为 float32 BGRA、还原成
    RGBA8 与 `poster_flat.png` **逐像素 maxΔ=0**；ImageMagick (OpenEXR 2.5.7)
    独立识别 Format: EXR / Geometry: 240x126 / Channel depth。两个库都不是自写解析器，
    因此这条是"真实 OpenEXR 库读取"而非"自己认为自己写对了"。
54. **Figma 插件桥落地（24 目标）**：`adapters/figma/` 产出确定性插件脚本
    （ES2017 async/await，`node --check` 可编译，调 `figma.loadFontAsync` /
    `createFrame` / `createRectangle` / `createText` / `appendChild` /
    `scrollAndZoomIntoView` 六个 API）与 `lac/figma-bridge` 节点树：图层 name 绑定
    IR 语义路径、frame 数值取 box、SOLID 填充色 0–1 归一化、文本 characters 取
    content、设计令牌转 8 个色板；`timeline` 显式为 null 并写进 note。
    `figmaAudit` 10 项 + `figma_smoke.py` 11 项用 node 编译器与 Python JSON 独立复验，
    逐项与 `poster.ir` 分片比对。**诚实边界**：不是 .fig 私有二进制格式，
    未在真实 Figma 中导入执行；脚本只保证可被解析且与 IR 数值同源。
55. **观测契约跟着能力一起长**：新增 `exrSmoke` / `figmaSmoke` 摘要与
    `extra.exr` / `extra.figma` 完整证据身份检查，`fuzzBundle` 的 RESERVED 保留键
    同步扩到 8 类冒烟；`demo:p2` 的"计划数"断言从 8 → 10（补 exr / figma），
    合规表从 19 → 27 项（新增 4 条：EXR 结构 / EXR 真实解码 / Figma 桥结构 /
    Figma 语义路径与色板）。所有新目标的 `reproducibility` 都走逐字节复现，
    观测文件仍按契约排除在字节比对之外。

56. **语义守恒矩阵（第 25 目标）**：`core/semantics/matrix.js` 把每条语义路径 ×
    每个导出计划展开成 `direct`（保真出口）/ `baked`（降级）/ `dropped`（不承载）/
    `absent`（未声明）四态矩阵，配 6 道不变量闸门：节点型目标里每条路径恰好一桶、
    路径必须保真或**显式降级**（烘焙带 reason，生成节点还带 modelHash）、
    语义路径以 `/` 开头且唯一、生成节点烘焙证据与 generators 同源、
    声明 `$tokens` 的目标不得把图层节点当保真出口、timeline 立场必须显式。
    编排层用 `declareTimelineStance` 统一给无 animation 能力的目标补声明，
    `annotateBakes` 统一注入模型指纹证据（bundle 与各验收入口共用，避免"只有一处看得到"）。
    **这里没有强行要求"每条路径至少一个保真出口"**：`n_gen`（proc-noise）与
    `n_effect`（contrast）本就无法在栅格/矢量/文档目标里保真，硬凑会让闸门变成假合规。
    矩阵如实标出 2 条降级路径及其 7 个烘焙出口，要求的是"降级必须留痕"，
    与 §17「源是语义，不是像素」一致。`fuzzSemanticMatrix` 6 类变异 × 60 组零漏检、
    合法基线零误伤；变异候选只在真会产生违规的位置挑，避免"没生效的变异"被误算漏检。
57. **交付证据总账 + 独立复核 CLI**：`core/evidence/ledger.js` 纯只读地重扫交付目录里
    12 份 `*-check.json` / `*-smoke.json`，与 29 行合规表逐条对账：
    verified 行的 evidence 必须可指认来源（工具名 / 测量词 / 数值指标），
    structural 行必须有通过的同目标 linter，`not-claimed` 不得被悄悄升级，
    并复算 6 对"交付字节 ↔ check 文件声明哈希"。`cli/lac-audit.js` 作为独立通道
    `npm run audit` 重算总账、与 demo 写出的 `evidence-ledger.json` 比对字节，
    实测"字节一致"——报告里的 verified 现在能在盘上找到对应证据。
58. **属性测试自身的质量修正**：首版 `fuzzSemanticMatrix` 报 45/60，
    排查发现不是闸门漏检，而是变异选到了不产生违规的位置（如把已在 baked 的节点
    再"复制进 baked"、把 carrier 目标的 timeline 警告清掉）。同时发现
    `semantic-token-target-separation` 用"有没有 n_ 条目"判断令牌目标，
    而 tokens 目标把图层节点列进 dropped 来显式不承载，会被误判成节点型目标。
    改为按"是否声明 `$tokens`"判定后，6 类变异全部 10/10 检出。
    属性测试自身的有效性，和被测闸门一样需要证据。

59. **规格覆盖矩阵（验收层产物，不凑第 26 个导出目标）**：`core/spec/coverage.js` 把
    README 已建立的 7 个 §17 章节锚点，串成「源码闸门 → verify 断言 → 盘上证据」的可复核链。
    gate 名从 `core/adapters/gates/orchestrate` 源码静态提取（156 个）、
    断言名从 `test/verify.js` 静态提取（145 个）、证据文件从交付目录列出；
    映射里写任何一个不存在的名字都会红。10 道闸门覆盖章节锚点完整性、
    gate/断言/证据引用存在性、分组编号存在性、目标复现覆盖、属性测试背书、
    reproducibility 通过、extra 键一致。**章节锚点只沿用 README 已有映射，
    `proxy` 描述本实现的可验证代理，不复述规格条文原文**。
60. **25 个目标的五类复现证据显式分类**：矩阵逐目标指认 `cacheKey`(11) /
    `reproducibility`(11) / `declared-hash`(15) / `gate-report`(2) /
    `bundle-property`(4)。这里没有把"没有独立 cacheKey"伪装成缺口，
    也没假装人人都有：只有 `css/tokens/webp/sequence` 四个基础文件目标靠
    `fuzzBundle` 的 50 文件零违规属性测试背书，白名单显式且不能虚扩。
    刻意加 `spec-dedicated-repro-not-bypassed` 闸门，防止通用属性测试变成万能兜底——
    首版确实出现过：删掉某目标的专属证据后它仍能靠 bundle-property 过关，
    变异测试只检出 2/8，收紧后 6 类 48 组全部零漏检、基线零误伤。
    `cli/lac-audit.js` 作为独立通道重算矩阵（10/10 闸门 + 变异 48/48），
    与交付的 `spec-coverage.json` 结论一致；复核时按交付文件的真实字段判定，
    不假设 canonicalize 后的 body 带顶层 `pass`。

61. **通用构建入口（`cli/lac-build.js`）**：把演示里写死的 fixtures 换成调用方
    `--ir / --tokens / --set / --out`，走与 demo 完全相同的 `exportBundle` 编排。
    参数解析、IR schema 编译期校验、tokenSet 语法校验、目标白名单、坏 JSON、
    闸门阻断都给可读错误与明确退出码（0/1/2），不抛裸栈。构建后自动跑
    `evidenceLedger`、`specCoverage` 与变异自检，写 `build-summary.json`。
    为验证不是只对固定样例有效，附 `examples/quickstart/`：320×180 画布、中文标题、
    新品牌色、30fps/8 帧、新语义路径与锁；实测 25 目标 / 13 份证据 / 总账与覆盖自检全绿。
62. **落地体检（`cli/lac-doctor.js`）与 CI**：只读检查 Node 版本、依赖锁、7 份构建期资产、
    引擎指纹稳定性、源码指纹与交付包一致性；把 25 个目标逐一对到
    `requires-external / 实证降级 / 优雅降级` 三类，并给出安装命令。
    `--simulate=bare` 模拟只跑 `npm ci` 的机器，实测 23 ready / 2 需外部工具 /
    3 实证降级 / 2 优雅降级且 `coreRunnable=true`。
    `.github/workflows/ci.yml` 与 `scripts/ci-local.sh` 按
    `npm ci → test → demos → audit → doctor → 外部输入构建` 同序执行，
    CI 显式断言 bare 降级矩阵必须如实报告，避免"本机装齐了所以全绿"的假象。
    体检入口以 `import.meta.url === pathToFileURL(process.argv[1]).href` 隔离 CLI 副作用，
    可被 verify 直接当函数调用。
63. **落地过程中抓出并修掉的三个真实缺陷**（都是"跑样例发现不了"的类型）：
    (a) 通用构建没注入 `uiVariants`，决策面变体网格空白、`ui-smoke` 直接红——
    改为 `adapters/ui` 在编排层未注入变体时给确定性单候选回退并留痕 `variantsFallback`，
    适配器不再依赖"调用方恰好传齐 6 个可选参数"的暗契约；
    (b) `tools/exr_smoke.py` 硬编码 `Geometry: 240x126`，换画布就误判失败——
    改为按 `poster_flat.png` 实际尺寸构造期望；
    (c) 合规表新增"规格覆盖矩阵"structural 行后，通用构建的 `evidenceLedger`
    找不到同目标 linter 证据而报假失败——改为通用构建也产出 `spec-coverage.json` /
    `coverage-check.json` / `summary.json`，与 `npm run audit` 结论互为旁证。
    另把 `specCoverage` 的源码静态提取做进程内 memo（按 root 缓存，附
    `clearSourceCache`），通用构建自检从 75 s 降到 11.6 s，且独立断言复核结论不变。

64. **部分交付包的 scope-aware 自检**：`--targets` 是文档里承诺的参数，但 v1.11 的
    `evidenceLedger` / `specCoverage` 都是按"全量 25 目标交付包"设计的硬阈值
    （证据≥8、合规表≥20 行、verified≥15、哈希对≥4、章节 17 个证据引用全在盘上、
    targets≥20、repro≥10）。实测 `--targets pptx,exr,semantics` 出的 11 目标包被判成
    "总账 3 项失败、覆盖矩阵 3 项失败"——**参数存在却不能用**。
    本轮给两个自检模块加显式 `partial` + `scope`：章节证据引用按 `evidenceOwner`
    判定是否在选中范围，`outOfScopeEvidence` 如实列出，`counts.evidenceRefs` 只数范围内引用；
    阈值只放宽"全包清单规模"，盘上证据的真实性、通过率、哈希复算、合规不升级一律不放。
    并加 `ledger-partial-scope-honest` / `spec-partial-scope-declared` 两道反兜底闸门：
    scope 必须与 `manifest.targets` 一致且小于 20 个目标，全量包不得借 partial 蒙混；
    独立断言同时验证"全包模式看同一部分目录仍须判红"。
    变异测试也跟着 scope 化：`ghost-evidence` 若注入到 out-of-scope 证据属于"变异没生效"，
    改为只对范围内证据注入，部分包 24/24 零漏检、基线零误伤。
    `cli/lac-audit.js` 按 `manifest.targets.length < 20` 自动识别部分包，
    用同一套闸门复核，输出标注"（部分包，N 目标）"。
65. **落地边界压力测试抓出的三个真缺陷**：
    (a) `--no-wipe` 复用目录时，上一次 25 目标的 `*-check.json` 残留会让
    本次 9 目标的部分包自检把陈留证据错当成本次实证（实测"9 目标 / 10 份证据 / 6 对哈希"）。
    改为无论是否 wipe 都按 `DELIVER_ENTRIES` 清单清掉已知交付文件，
    只保留 `.cache/` 与追加式 `events.ndjson`，清理数量写进 `delivery.staleRemoved`；
    总账另加孤儿检测：交付字节存在但对应 check 文件缺失即判红。
    (b) `--set brand-a/dark` 但令牌文件只有 `base/light/component` 时，
    `TokenSet.flat` 会静默跳过缺失层，调用方以为换了 dark/brand 实际没换——
    现在 `build-summary.warnings` 列出 `missingLayers`/`criticalMissing` 并同步提示控制台。
    修复过程中还发现 `summary` 对象里 `warnings` 键被后面的
    `warnings: (bundle.warnings||[]).length` 覆盖成 0（JS 重复键静默后者胜），
    改名为 `bundleWarnings` 并加静态断言防回归。
    (c) `npm run <script> -- --json` 会把 npm 的 banner 混进纯 JSON 输出，
    CI 里改用 `node cli/lac-xxx.js ... --json`，并在 CI / 本地脚本里新增
    部分包、`--no-wipe` 陈留清理、陈留数量断言三组回归路径。

66. **服务化成品（v1.13）**：`server/core.js` 是可独立断言的纯函数层
    （恒定时间鉴权、请求白名单校验、CLI 参数拼装、路由解析、有界并发 `TaskQueue`、
    确定性 `bundleZip`），`server/lac-server.js` 只做 HTTP 壳与 spawn 编排。
    这样"服务能不能用"不靠肉眼点页面，而是能进验收套件。
    安全边界写死在启动与校验两层：`LAC_HOST` 非回环且无 `LAC_TOKEN` 直接拒绝启动；
    `outName` 白名单 + `outDir.startsWith(workDir + sep)` 双重防目录穿越；
    请求体 2 MiB、日志 400 行、队列 32、ZIP 单文件 8 MiB/总量 32 MiB/200 文件上限；
    任务 id 沿用 pid+序号的零随机源约定。
    任务执行走与 `build:run` 完全相同的 CLI，输入写临时目录并在 close 后删除，
    只有 `stdout` 的 `--json` 摘要被采纳为成功凭据（还要过 `ledger.pass`/`specCoverage.pass`），
    超时 SIGTERM 终止并留痕。下载包用 `core/zip.js` 的确定性 store ZIP，
    同一批交付字节 → 同一份下载包，可用 `unzipStore` 独立解包。
67. **服务化压力测试抓出的两个"外部输入才暴露"的缺陷**：
    (a) 控制台示例与冒烟用的 IR 只有 3 个普通节点、没有 generator，
    而 `semantic-generator-bake-evidence` 闸门硬要求 `genBakes.length > 0`——
    等于把"参考样例恰好有生成节点"当成所有调用方 IR 的硬要求，导致简单 IR 全链路判红、
    服务任务 `failed`。改为条件式不变量：`applicable=false` 时通过但如实标注"不适用"，
    存在生成节点烘焙时仍强制 `modelHash` 与 generators 同源，变异测试相应跳过无效变异。
    (b) IR 无 `timeline` 时 `sequence` 目标合法缺席，
    `spec-dedicated-repro-not-bypassed` 却要求 4 个白名单目标全部在场，
    把"可选目标没产出"误判成"白名单被虚扩"。改为只要求出现的白名单目标
    确实没有专属证据、且至少出现一个。这两处都是"跑固定 fixtures 永远发现不了、
    别人一传自己的 IR 就炸"的类型，也是本轮把服务化当成品而不是当 demo 的原因。

## 明确限制

- 演示画布 240×126（规格示例 1200×630 的等比缩小），便于快速验证。
- 文本用构建期生成的 1618 字形位图 atlas（Alibaba PuHuiTi 2.0 中文 TrueType），覆盖语料内字符；缺字回退为方框并计入 `text.metrics.missingGlyphs`。
- PDF 为自写最小 1.4 子集（节点 opacity 由 ExtGState 表达）：文本/形状可编辑，中文以 1-bit 字模
  ImageMask 承载像素并保留不可见真文本层；ASCII 可编辑文本用 Helvetica，与 LAC 字模 atlas 的
  字形差异是真实 RIP 比对中唯一成片的残余差异（其余 90% 像素完全一致）；
  `pdfx4` 为 PDF/X-4 **结构候选**（自生成近似 ICC、OutputIntent、实时透明度、XMP 版本键、
  全字体嵌入与 ToUnicode），结构预检 17/17；字体默认按交付文本动态切子集（运行时需 fontTools，
  不可用时回退 1618 字形全量池并留痕），字符集外字符回退空格；
  **不声称任何 PDF/X 合规**，veraPDF 在本环境不可获取，画布像素仍由字模位图承载。
  `poster-x1a.pdf` 为 PDF/X-1a:2001 结构候选（21/21 预检、带 A2B0 的 CMYK ICC OutputIntent、
  去透明、全字体嵌入、真实 gs RIP 与 CMYK 数值往返），但 A2B0 的 CLUT 是 GCR 近似模型而非
  印刷机特性数据、矢量降级为全画面位图，**同样不声称合规**。
- SVG 动画仅标注 SMIL 并校验静态首帧；Lottie 为最小子集（结构 spec 复验 + svg/canvas 双渲染器
  真实播放 + 关键帧数值比对），文字由 1618 字形 atlas 转出的字模轮廓 chars 承载，
  `glyph-chars-contract` 保证轮廓非空；未做移动端播放验证，canvas renderer 的 glyph 矩阵缩放
  与 svg 不同，字形在该渲染器下更细；bodymovin chars 是字体级，填充色只能统一取首个文本层颜色。
  CMYK 为近似 GCR 换算；A2B0 只证明色彩转换路径可用，不是 ICC 色彩管理精度。
- PPTX 以 python-pptx/OPC 结构复验 + 真实 LibreOffice Impress 打开/转为证据，
  **未在真实 PowerPoint 中打开**；
  Style Dictionary 5.8.1 四平台实测矩阵已固化（`fixtures/style-dictionary-matrix.json`），
  但 CSS Color 4 在 Swift/Compose/Flutter 无 transform 覆盖，默认 hex 安全模式。
- VLM 感知探针已可插拔，但真实视觉模型未实调；generator 默认仍是程序化引擎 + 确定性 stub，
  `registerEngine(name, {version, weightsHash, render})` 已提供真实模型接入点并由
  `fuzz-model.js` 以权重派生的确定性 stub 实证级联失效（**非真实生成模型调用**）。
  决议回写与令牌 patch 重编译均已落地。
- OpenEXR 只承载最终合成画面的 FLOAT RGBA，不承载图层/文本/timeline；未实现
  tiled / multipart / 压缩编码 / HALF 通道。Figma 桥是插件脚本 + 节点树，不是 .fig
  私有格式，未在真实 Figma 导入。未实现 PSD 文本引擎数据。
- 交付包默认以交付模式出包；裸值逃逸的阻断在 `demo:p2` 第 5 阶段单独演示。

## 交付包（demo 生成）

```
deliver/2026-12-24_v4/            (25 目标示例)
  manifest.json      targets / tokenSet / irHash / engineVersion / dependencyLock / cacheKeys / optional / extra
  poster.psd / poster.pdf / poster.svg / poster_flat.png / poster.webp / poster.avif / poster.tiff / poster.ico
  theme.pptx         OOXML 主题（品牌色注入）
  poster.json        Lottie 动画（字模轮廓 chars，svg / canvas 双渲染器可用）
  decision-center.html  六个决策面（可直接浏览器打开）
  print-check.json  CMYK linter + ghostscript 校验
  poster-x4.pdf / pdfx4-check.json   PDF/X-4 结构候选与预检报告
  poster-x1a.pdf / pdfx1a-check.json PDF/X-1a 结构候选与 21 项预检报告
  poster.sketch / sketch-check.json  .sketch 结构候选与 9 项预检
  poster-ae.jsx / poster-premiere.xml / bridge-check.json  AE / Premiere 桥
  icc-check.json 交付 CMYK ICC 的 A2B0 / lcms / gs 转换路径实证
  poster.exr / exr-check.json / exr-smoke.json  OpenEXR 结构与真实解码实证
  poster.figma.json / poster-figma.js / figma-check.json / figma-smoke.json  Figma 插件桥
  external-validation.json  外部工具链独立校验（SSIM/ICC/OutputIntent/字体嵌入边界）
  generator-cas.json  生成模型指纹与内容寻址记录
  semantic-matrix.json / semantics-check.json  语义守恒矩阵与 6 道不变量
  evidence-ledger.json  交付证据总账（9 项复核 / 12 份证据 / 6 对哈希复算）
  spec-coverage.json / coverage-check.json  规格覆盖矩阵与 6 类变异属性测试
  compliance-table.json  31 项平台合规表（证据分级 / not-claimed）
  ui-smoke.json      决策面客户端脚本冒烟结果（最小 DOM mock 真实执行）
  poster.ir/         IR 分片（每节点一个 JSON，可直接 diff）
  tokens.json / tokens.css / tailwind.config.js / colors.xml / LACColors.swift
  decompile.json     PSD 反编译报告
  frames/*.png + sequence.json   timeline 序列帧
  events.ndjson      追加式事件日志
  report.json        确定性报告：探针/闸门/导出计划/复现/反编译/扩展目标
  observations.json  非确定性观测留痕：cacheTrace / cacheStats / audit / runtimeProbe
                     / browserSmoke / lottieSmoke / ripSmoke / officeSmoke / bridgeSmoke / iccSmoke
                     / exrSmoke / figmaSmoke
                     （完整证据在 extra.ui / extra.lottie / extra.rip / extra.office / extra.bridge
                      / extra.icc / extra.exr / extra.figma）
```

## 已完成（累计）

- 决策面审计闭环：观测留痕 → 审批项 seq 关联 → "警告在何时被谁处理"可回溯，审计日志独立不污染复现。
- 语义守恒矩阵（第 25 目标）：8 条语义路径 × 10 个导出计划逐格展开，6 道不变量拦截静默降级、
  双桶重复、模型指纹缺失、令牌/图层语义混淆、timeline 立场沉默；6 类变异 60 组零漏检。
- 交付证据总账与独立复核 CLI：13 份盘上证据与合规表逐条对账、6 对声明哈希复算，
  `npm run audit` 重算结果与 demo 生成的总账字节一致。
- 规格覆盖矩阵：7 个 §17 章节锚点 → 25 个 gate 引用 / 7 个断言引用 / 17 个证据引用，
  10 道存在性闸门；25 个导出目标按五类复现证据显式分类；6 类覆盖失真 48 组零漏检。
- 可落地闭环：通用构建入口接入外部 IR/令牌、落地体检与降级矩阵、CI 与本地等价脚本、
  接入样例、性能基线与故障排查；`examples/quickstart` 用全新画布/中文/品牌色/帧率跑通 25 目标。
- 部分交付包与陈留证据治理：自检范围随 `--targets` 收缩但强度不降、`audit` 自动识别部分包、
  `--no-wipe` 按清单清理陈留文件、令牌层缺失显式告警；CI 覆盖这三组边界。
- 可部署服务成品：Bearer 鉴权、有界并发任务队列、异步构建、状态/日志/ZIP 下载、
  内置控制台、健康检查，零第三方依赖；第 15 套验收 + 14 项真实 HTTP 冒烟 + CI 启动验证。
- 科研极简落地页与事实核查：61+ 项声明与盘上产物逐项对账，变异注入可检出，CI 独立一步。
- PSD 交接审计与语义 diff：9 道闸门、60 组变异零漏检，CI 独立一步；明确不声称从 PSD 重建完整 IR。
- 源码落地审计：27 项真实执行检查，覆盖恒真闸门、ZIP 递归、时间戳、指纹稳定性与危险输出目录，CI 独立一步。
- 平台合规表与 PDF/X 校验器接口：31 项证据分级摊开，`not-claimed` 不因外部校验通过而自动升级。
- 可插拔规划器与编译期校验：幻觉计划的 14 类违规全部可静态拒绝；编译期校验已接入默认规划链路，
  模型指纹不进 `cache_key`。
- 决策面双重冒烟：vm 最小 DOM 执行 + 真实 Chromium（六面板 / 计划卡 / 交互 / 决议下载 / 控制台），
  并借此修掉交付包计划卡为空的真实缺陷。
- 依赖锁去硬编码：精确版本取 `package-lock.json`，运行时探测与引擎指纹严格分离。
- 四类属性测试：并行 DAG 交织、全目标字节级复现、编译期变异零漏检、模型权重级联失效。
- 真实 Lottie 播放器冒烟：补齐播放器契约与字体表，修掉白屏/文字染白，关键帧位移与
  LAC 线性插值逐帧数值一致；"跨格式动画不得漂移"有了硬证据。
- 生成引擎 `render` 接入点 + `unregisterEngine`；原子写零随机源，`runtimeProbe` 进程内 memo。
- 真实 RIP 冒烟：修复字模白底/尺寸错位与烘焙层被覆盖，PDF 与 PDF/X-4 候选在 gs 上
  与 LAC 渲染 90% 像素完全一致（SSIM≈0.895）。
- 真实办公软件冒烟：LibreOffice Impress 打开 PPTX，页数与 `sldSz` 页面尺寸吻合。
- .sketch 结构候选与 AE / Premiere 桥：22 目标，语义路径身份绑定 + 跨目标关键帧数值三角证据。
- 交付 CMYK ICC 的 A2B0 转换路径实证（lcms + gs ICCBased 探针），合规表扩到 19 项；
  CLUT 仍为近似模型，色彩精度不声称。
- Lottie 移动端上下文冒烟；观测契约补 `iccSmoke` / `bridgeSmoke` 身份与保留键检查。
- OpenEXR 1.7 目标：真实 OpenCV / ImageMagick(OpenEXR 2.5.7) 解码逐像素零误差；
  Figma 插件桥：可编译脚本 + 语义路径节点树 + 色板，24 目标、合规表 27 项。
- PDF/X-1a 结构候选（20 目标）：CMYK ICC、去透明、全字体嵌入；真实 gs RIP SSIM 0.9764
  与 CMYK 数值往返有界，合规表扩到 18 项。
- Lottie svg / canvas 双渲染器冒烟：字模轮廓 chars 让中文真正画出，截图墨点与逐帧像素
  都成为证据；修掉 `it` 空洞、`/DefaultCMYK` 白屏等真实缺陷。

## 下一步

- **P4 收尾**：在能获取 veraPDF / Acrobat preflight 的 CI 中注入 `registerPdfxValidator` 跑
  PDF/X-4 与 PDF/X-1a profile（两档结构候选、17/17 与 21/21 预检、lcms 可解析 ICC 均已就绪）；
  带印刷特性数据的官方 CMYK ICC 与色彩数值精度校准仍待实现（A2B0 转换路径已实证）。
  校验器接口与合规表已就绪。
- **P3 扩展**：Open XML SDK Validator 独立校验；真实 Figma 中导入插件桥脚本
  （当前只做到 node --check 编译 + 节点树数值对齐）、.fig 私有格式支持。
  （OpenEXR / .sketch / AE-Premiere / Figma 桥、决策面与 Lottie 三上下文均已在真实工具链验证。）
- **P2 增强**：接入真实 LLM 规划器（实现 `provider.propose`，过 `compilePlan` 即可）、
  真实 VLM 排序与批注消解、接真实生成模型走 `registerEngine(...{render})`
  （接入点与权重级联失效已就绪，当前仍是确定性 stub）。
- **仍缺外部服务**：真实 PowerPoint / Figma 打开、veraPDF / Acrobat preflight 实跑、
  Open XML SDK Validator、带印刷特性数据的官方 CMYK ICC。
  （LibreOffice Impress 与 ghostscript RIP 已实跑，但不等价于这两项。）

## 相关项目

- [anime-avatar-studio](https://github.com/johboby/anime-avatar-studio) — 分层部件拼装 + 参数化表情姿态的动漫角色生成原型
- [hybrid-ai-v05](https://github.com/johboby/hybrid-ai-v05) — 混合AI前沿架构落地方案研究与参考实现
- [product-mvp](https://github.com/johboby/product-mvp) — 产品 MVP 定义、验收文档与构建工具包

## 联系与交流

- **公众号**：揽月界（企业介绍与产品动态）
- **邮箱**：samhoclub@163.com
- **微信**：cy321one
- **博客**：https://johboby.github.io/lanyuejie-blog/
- **问题反馈**：提交 [Issues](https://github.com/johboby/lac-reference/issues)，或通过邮箱/微信联系
