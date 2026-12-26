# qq-health-guard

检测 QQ 机器人「回合静默失败」并在日志里主动报警。2026-10-17 事故的直接产物：
preset 未知 prompt 变量让每个回合在装配阶段就失败，机器人完全不出声，但
dshReady=true、端口全通、无用户可见错误——故障存活 18 分钟 / 107 次连续失败，
直到用户主动反馈才发现。

## 机制

- 挂 `system-prompt/assemble`（每轮必过），节流（`MIN_INTERVAL_MS`=90s）后扫描
  `peer-fleet/state/bridge.log`：找「回合出错 / unknown prompt variable / 通道失败」，
  连续 N 次无成功产出 → 写显眼告警；恢复时写「已恢复」。
- 心跳计数 `HEARTBEAT_EVERY`=10；两个定时器回调都有 try/catch
  （2026-11-11 修复：丢常量 + 回调抛 ReferenceError 曾崩掉整个 DSH host，提交 d1d5625）。
- 只读日志，不写业务数据；自身失败只少一条告警，不影响主流程。

## 日志与路径

- 告警日志：`../logs/qq-health-guard.log`（工作区根 logs/）。
- ⚠️ `index.mjs` 顶部 `WS` 可通过环境变量 `DSH_WORKSPACE_DIR` 覆盖，默认自动向上推导工作区根。

## 部署

repo→DSH profile node_modules 真实拷贝、无自动同步；改完两边同步 + 重启 DSH。