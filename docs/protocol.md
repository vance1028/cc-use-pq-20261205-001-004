# 现场设备协议

## 设备身份与补传

场地布局将一个门磁、人数传感器和控制器绑定到每个舱位。主管为设备开通 `generation` 和 `boot`，设备从序号 1 上报。单帧字段如下。

| 字段 | 含义 |
| --- | --- |
| generation、boot | 主管配对得到的绑定身份 |
| seq | 当前绑定下的连续正整数 |
| observedAt | 设备观测的 UTC Unix 毫秒，同次启动内非递减 |
| kind | sample 或仅限控制器的 ack |
| data | 与设备职责对应的对象 |

门磁样本用 `closed` 表示闭合，人数样本使用整数 `count`，控制器样本使用 `mode`（idle、running、fault）和 `commandId`。未执行任何指令的控制器可报告 `commandId: null`。回执包含 `commandId`、`result`（applied 或 rejected），拒绝时需带简短 `reason`。

控制器在布局设备项中用 `profile` 声明协议代际，缺省为 `modern`（上述 `commandId` 契约）。`profile: "legacy"` 表示旧代计数播放器：它不能报告指令编号，样本 `data` 改为 `{ "mode": "running", "program": "coral", "counter": 3 }`，其中 `program` 在无当前节目时为 `null`，`counter` 是本次上电以来每次切换节目或运行模式后递增的非负整数（部分旧固件在播放自然结束时也会让同一计数加一）。legacy 控制器不接受 `ack` 帧，也不允许携带 `commandId`；modern 控制器收到 legacy 形状或反之都会按 `invalid_input` 逐帧拒绝。两代控制器可以在同一布局的不同舱位同时运行，业务接口、幂等键和事务边界完全相同。

网关按序号接受帧，同一绑定、序号和内容重复提交，返回初次处理结果。序号不连续、内容冲突或观测时间非法时保留原进度。允许的未来时钟偏差在布局中配置，已接收的未来观测在新鲜度计算中截到接收时刻。比历史窗口还旧的帧只归档，不更新舱况。批次按顺序逐帧提交，HTTP 响应中的 `results` 可含不同状态，成功帧的 `value` 保留对应 `seq` 和 `generation`。节点只清退收到正确回执的连续前缀。设备应在各自的新鲜度窗口内持续上报，即使内容没有变化。

## 控制和交接

只有人数相符、门闭合、控制器待机且设备状态均新鲜时能开场。停场前会撤下尚未取出的开始指令；已经取出过的开始必须走停场确认。控制器要按绑定、指令 ID 与整数 `ordinal` 识别重发和覆盖，拒绝执行已过 `expiresAt` 的指令。设备确认动作已经生效后发送回执，再发送带同一指令 ID 的实测状态，两条消息可在不同时间到达。运行受设备本地的 `durationMs` 限制，网关也独立安排到时停场。

网关根据接收时间、设备时间和绑定检查证据。新观测赶不上已失效的状态窗口时会先触发停场，补传不能追溯地恢复已失去的启动资格。迟到回执留在事件流中，停场未确认的舱位进入安全留置。要解除留置，值班员先接手登记，主管确认旧交付窗口已经结束，之后有足够新的、同舱的空舱、门磁和控制器待机证据。业务操作和对应出站指令、事件、收据在同一个 SQLite 事务里提交。

## 旧代计数播放器的归属判定

legacy 控制器没有指令编号，网关用“下发基线 + 计数跃迁”把一次运行观测归到具体场次的指令：

1. 指令首次经 `poll` 交付时，网关记录当时控制器最新样本的 `counter` 作为 `command.legacy.baselineCounter`（与 `firstDeliveredAt` 同事务持久化，网关重启不丢失）。
2. 开场指令的运行样本只有在以下条件全部满足时才确认本场开场：信号新鲜且属于同一 `generation/boot` 绑定；`mode=running`；`program` 与指令节目一致；样本观测时间不早于首次交付；`counter > baselineCounter`。满足后场次按与新机相同的路径进入 `running`，事件流记录 `legacy_attribution`（判定）和 `legacy_start_confirmed`（基线计数、观测计数），指令的 `resolution` 为 `running_confirmed`。
3. 若读到相同节目但 `counter <= baselineCounter`，说明计数自本次指令下发后没有跃迁，该运行状态来自更早的动作（旧场次或延迟的旧查询）。判定码为 `counter_before_delivery`，场次保持 `starting`，`session.legacyVerdict` 与 `legacyVerdictTrail` 保留每次判定；绝不仅凭节目名确认重试场次。
4. 同一绑定内出现计数回退（例如 2 之后收到 0）判定为旧机重启并清零：设备流记录 `counterReset` 并写入 `legacy_counter_reset` 事件；未决留置的诊断会被标注。主管随后用更高的 `expectedGeneration` 和新 `boot` 重新配对，设备流与计数链重新开始。
5. 停场指令用交付之后的新鲜 `idle` 计数样本确认（`legacy_idle_confirmed`）；自然结束引起的计数递增只会抬高后续指令的基线，不会被误判为某条指令的动作。
6. 开场证据在 `startTimeoutMs` 内未达成时，沿用既有超时停场流程；停场在 `stopTimeoutMs` 内仍无合格 idle 证据则进入安全留置，留置 `diagnostics` 携带计数基线、最新观测、重置信息和判定轨迹。值班员可正常停场或在布局中缩短超时；证据充分时 legacy 开场与新机一样正常完成，不会被一概标为未知。

`GET /v1/sessions/{id}` 的 `command.legacy` 给出 `baselineCounter`、`confirmedCounter`、`verdict`；`GET /v1/zones/{zone}` 的 `signals.controller` 与 `GET /v1/devices/{id}` 给出 `profile`、样本中的 `program/counter` 和 `counterReset`；`GET /v1/events?device=...&kind=legacy_counter_reset` 可单独追查重置。

## 启动合成设备

`node src/node/main.js --help` 显示参数。节点在不同本地 SQLite 文件中保存绑定及待传数据。主管配对之后用 `bind` 登记代数和启动标识，门磁与人数节点用 `sample` 追加当前观测，`flush` 尝试补传。虚拟控制器用 `control` 执行一轮回执补传、取令、逻辑播放和状态上报。离线时可通过 `watchdog` 推进本地运行时限。不再使用的绑定还剩未传记录时，需要明确确认后才能清退它们。上传及控制命令从环境变量 `EXHIBIT_DEVICE_TOKEN` 读取本站的设备凭据。

旧代计数播放器用 `--profile legacy` 运行同一套子命令：`control` 按整数 `ordinal` 去重执行串行指令，每次真正的节目/模式切换让本地计数加一（自然结束是否加一由合成播放器的固件变体决定），只入队 `{mode, program, counter}` 样本、不发送指令回执；`watchdog` 推进自然结束并补报计数跃迁，`status` 输出 `program/counter`。完整的现场三幕演练（应答丢失但已执行、相同节目来自旧动作、重启清零后解除留置并接待下一场）运行 `npm run drill`，脚本使用 `samples/layout-mixed.json`（`reef`、`village` 为 modern，`tour` 为 legacy）在临时目录启动真实 HTTP 服务和合成旧播放器并逐项断言；`samples/layout.json` 仍是双新机舱的基础示例，`samples/layout-mixed.json` 展示两代混用的布局写法。
