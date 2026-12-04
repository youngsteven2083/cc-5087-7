# 节拍偏移校准器（Beat Offset Calibrator）

一个带**独立图形入口**的节拍偏移校准项目。打开有固定延迟的校准音即可开始敲击，
校准器向输入判定器交付**延迟估计与 95% 置信区间**；判定器把**歧义节拍退回请求补敲**。
项目同时模拟时钟漂移、玩家固定抢拍、漏拍、整段等量延迟等场景，并用一段**盲留新谱**
核对提示声、实际击键与命中窗口为何移位。

零第三方依赖，仅使用 Node.js 内置模块。

## 运行

```bash
npm start                 # 启动图形入口并尝试打开浏览器 http://localhost:5173
PORT=5200 npm start       # 自定义端口
NO_BROWSER=1 npm start    # 无头环境，仅启动服务
npm test                  # 运行回归用例（node:test）
```

## 图形入口的五个页签

1. **校准关卡（可玩）**：校准音按固定间隔播放并叠加可配置的输出固定延迟与输入抖动，
   操作者跟随拍点敲 `空格 / F / J` 并回听，结束后从**偏移残差分布**复盘这次输入的后果。
   输出延迟与输入抖动作为两个独立变量分别报告；可一键「进入节拍偏移校准 →」。
2. **节拍偏移校准**：读取有固定延迟的校准音所用的**旧格式**并在本项目内识别版本；
   把旧的整帧补偿迁移为采样数，校准档同时记录采样率转换参考钟并校验老谱首音偏移。
   左侧同屏展示版本识别、两种换算落点对照（已选定“随校准记录保存参考钟”）与按生效区段
   重算的采样表，右侧是记录可回指拍位的偏移残差分布；「节奏演奏台」可重开转换后的
   校准音复查分布，下方可用相同敲击时刻回放练习场景并复查漏拍对应关系。
3. **场景实验**：选择场景与校准办法运行，查看偏移、置信区间、离群、漏拍、漂移、段延迟。
4. **逐步复看**：可单独选取「仅偏移残差分布」或「仅逐拍时间线」，逐步核对
   提示声时刻 → 校准目标 → 命中窗口 → 实际击键的移位关系。
5. **设备配置**：延迟以**采样数（v2）**为记录单位并保留整帧出处，写明帧率与音频采样率
   （转换参考钟）；切换设备后写回磁盘并可读回。旧的整帧档（v1）仍可直接读取与迁移。

## 目录结构

```
bin/start.js            独立图形入口启动器
src/device.js           设备配置（v1 整帧 / v2 采样数、帧率、采样率参考钟、持久化读回）
src/migration.js        旧校准音格式版本识别、首音偏移校验、整帧→采样数分段迁移（主实现）
src/legacy.js           旧格式读取入口（migration 的别名）
src/profile.js          校准档归档、拍位回指残差分布、同刻回放、漏拍对应复查
src/clock.js            理想拍点与时钟漂移模型
src/model.js            统计工具：MAD、OLS、t 分布临界值、确定性 RNG
src/calibrator.js       校准器核心（网格对齐、离群建模、两阶段法、联合 DP、段检测、留出验证）
src/scenarios.js        可复现场景（全部带随机种子）
src/judge.js            输入判定器（命中窗口、歧义退回补敲）
src/blindchart.js       盲留新谱生成与结算
src/review.js           残差分布直方图与逐拍时间线
src/server.js           零依赖 HTTP 后端（含旧档迁移/校准档/回放接口）
web/                    浏览器图形端（含与后端同构的校准逻辑 calibrator-web.js）
config/devices.json     随项目附带的设备配置（已迁为 v2 采样数，保留整帧出处）
config/calibrations/legacy/  两份旧格式校准结果：输入器名称相同、延迟不同（含中途切采样率区段）
config/calibrations/profiles/ 图形端保存的 v2 校准档（运行时生成）
scripts/seed-legacy-records.js  重新生成两份旧格式夹具（确定性）
test/                   回归用例（calibration + migration）
```

## 残差约定与两类污染

残差 `residual = tapTime - beatTime`，正值表示偏晚（设备慢/玩家晚）。

设备固定延迟与演奏者漏拍会污染**同一残差序列**，本项目把它们分开建模：

- **整体时差**：内点残差的均值（设备固定延迟 + 玩家系统性偏移的合并量），
  配 t 分布 95% 置信区间；输入抖动用残差标准差刻画，作为独立变量。
- **离群击打**：用中位数绝对偏差 MAD（阈值 3×MAD）单独识别，不参与整体偏移；
  漏拍通过对齐后的空拍检出，多敲通过无归属击打检出。

> 设备延迟与玩家固定偏移在残差均值中**数学上不可单独识别**——
> 玩家固定抢拍（-35ms）与设备延迟（+80ms）合并表现为约 +45ms 的均值。
> 校准只负责交付这个可观测的合并时差。

## 两种校准办法

1. **先对齐拍号，再估设备时偏（two-step）**：先用击打间隔中位数恢复拍周期
   （个别 2 倍间隔的漏拍不影响中位数），再在一个周期内搜索相位，最后估时偏。
2. **同时求漏拍位置与固定延迟（joint-dp）**：在候选延迟网格上跑动态规划，
   状态转移在「匹配 / 漏拍 / 多敲」之间选择，最小化
   `匹配平方误差 + λ·(漏拍数+多敲数)`，一次性给出延迟与漏拍位置。

## 关键场景与期望

| 场景 | 期望结论 |
| --- | --- |
| 固定延迟 | 偏移估计贴近真值，95% CI 覆盖真值，抖动独立报告 |
| 漏拍 | **漏拍不应平移后续对应**；偏移不被拖走，漏拍位置被检出 |
| 漏拍 + 留出节拍 | 用含漏拍的训练段校准，在留出节拍上验证没把漏拍当成设备慢 |
| 整段等量延迟 | 检出唯一跳变点，前段保持原延迟、后段整体平移一个 shift |
| 时钟漂移 | OLS 斜率（ppm）区间覆盖真值，截距还原起点时偏 |
| 玩家固定抢拍 | 残差均值 = 设备延迟 + 玩家偏移，二者不可拆分 |
| 离群多敲 | 进入 MAD 离群集，不污染整体偏移 |
| 歧义节拍 | 两候选近等距时判定器退回 `ambiguous-nearby-beats` 请求补敲 |

## 盲留新谱如何解释移位

校准完成后才生成、从未参与校准的新谱。对每个音符给出：

- 提示声时刻 `cueMs`（校准音拍点）
- 校准目标 `targetMs = cueMs + offsetMs`（窗口中心）
- 三级命中窗口关于 `targetMs` 对称
- 实际击键与相对窗口中心误差

因此「听到提示声」与「该在何时敲下」之间固定相差一个校准偏移，
命中窗口也整体平移该偏移，而不是围绕提示声本身。

## 设备配置与整帧→采样数迁移

`config/devices.json` 中每个设备写明帧率与音频采样率（转换参考钟）。当前随项目附带的
设备档已迁为 **v2**：`compensationUnit: "samples"`，输出/输入延迟以整数
`outputLatencySamples / inputLatencySamples` 为记录单位，同时保留
`outputLatencyFrames / inputLatencyFrames` 与毫秒值作为出处。`config/state.json`
记住当前设备，重启或切换后可重新读回。`DeviceConfig` 同时兼容 v1 整帧档：v1 在设备
读取处用当前采样率派生采样数（换算落点 A）；v2 直接采用档内采样数并用档内参考钟还原毫秒。

### 两种换算落点的对照与选定

| 落点 | 做法 | 重开/换设备 | 中途切采样率 |
| --- | --- | --- | --- |
| A. 设备读取处换算 | 读配置时用设备**当前** `audioSampleRate` 把整帧折成采样 | 旧档会被新采样率改写 | 全段一次换算，区段错误 |
| B. 随校准记录保存转换参考钟（**选定**） | 迁移时把每区段 `frameRate/sampleRate` 写入校准档，采样数随档持久化 | 按档内版本与参考钟还原，稳定 | 按生效区段分别重算 |

`migration.compareConversionStrategies()` 与图形端「节拍偏移校准」页左侧给出同一对照结论。

### 旧校准音格式与版本识别

旧格式是有固定延迟的校准音记录（`format: "beat-offset-calibrator/calibration-tone"`,
`schemaVersion: 1`）：延迟按整帧记录，含输入器名称、设备帧率/采样率、拍点 `beats` 与
敲击时刻 `taps`。`src/migration.js` 的 `identifyVersion` 做版本识别：

- v1 整帧档 → `migrateRecord` 产出 `schemaVersion: 2`、`unit: "samples"` 的校准档，
  并执行 `validateFirstNoteOffset`（声明首音偏移 vs 首拍观测，容差 1ms）；
- 已迁的 v2 档再次打开 → 直接识别为 v2，`migrateRecord` 返回 `already-current`，不二次换算；
- 设备中途切采样率时，旧档的 `sampleRateSegments` 给出**生效区段**（拍位/时间范围 +
  该区段自己的帧率与采样率 + 整帧延迟），迁移对每段独立执行
  `samples = round(frames * sampleRate / frameRate)`，`compensationAt(profile, {beatIndex})`
  按拍位选取区段并用该区段参考钟还原毫秒。

`config/calibrations/legacy/` 保留两份旧校准结果：输入器名称同为 **USB 麦克风 U-01**，
延迟分别为 100ms（60fps/48kHz，4+2 帧）与 166.667ms（30fps，3+2 帧；0–5 拍 48kHz、
6–11 拍切 44.1kHz）。归档以文件/`profileId` 为身份，**不按输入器名称去重**，两份始终
同时列出、分别重开。

### 校准档与可回指拍位的残差分布

每次校准可存为 v2 校准档（`config/calibrations/profiles/` 或测试临时目录），档内保存：

- `referenceClock: { frameRate, sampleRate }` —— 本次换算参考钟；
- `compensation.offsetMs / offsetSamples` 与置信区间、抖动；
- `residualRecords: [{ beatIndex, beatTimeMs, tapTimeMs, residualMs, inlier }]` ——
  每条残差都回指对应拍位；`distribution.bins[].items` 同样携带 `beatIndex`，
  图形端柱下拍位标记可点击定位到逐拍表行。

练习场景由固定种子生成，`profile.replayPractice` 用相同敲击时刻重复回放并给出
`tapFingerprint`；对 `missed-beat`（第 7 拍漏敲），`verifyBeatCorrespondence` 逐拍核对：
漏拍只产生空拍，其后匹配拍号序列必须仍是 `[8..15]`（`noShiftAfterMiss: true`），
即**漏拍不应平移后续对应**。

### 新增 HTTP 接口

- `GET /api/legacy/records`：列出归档中的旧格式结果（含版本、输入器名、延迟、区段数）与策略对照；
- `POST /api/legacy/inspect`：对提交的记录做版本识别与首音偏移校验；
- `POST /api/legacy/migrate`：`{file}` 或 `{record}` → 识别 + 校验 + 分段迁移，`save:true` 同时入档；
- `POST /api/calibration-tone/open`：重开旧档/已迁档，返回迁移信息、重算校准、拍位残差分布与漏拍复查；
- `GET/POST /api/profiles`、`GET /api/profiles/:id`：校准档列表/保存/读回；
- `POST /api/practice/replay`：同刻回放练习场景，返回指纹、拍位残差分布与对应关系复查。
