# qq-mode-console

QQ bridge mode console：在 DSH 设置侧暴露 `qq-mode` 命名空间
（`chat` / `closed-agent` / `reserved` / `reserved2`）。

## 现状

- **只有 host 半**：注册设置命名空间供桥接读写；浏览器 UI 卡片未实现
  （DSH 设置页没有 qq-mode 卡片，模式切换走桥接控制台顶部按钮）。
- 桥接每 5 秒读取一次；桥接控制台切换会写穿 DSH 设置与本地 `state/mode.json`。

## 0.2.0 契约

- DSH 0.2.0 删除了 `ctx.settings.register()`；命名空间改由 **loader entry id +
  导出的 Config** 推导。`scripts/test-qq-mode-plugin.mjs` 钉住三点前提，
  并断言已删除的 API 不会被照旧加回。

## 结构

- `lib/index.js`：host 入口。
- `cordis.patch.yml`：插入 profile 的插件行。

## 部署

repo→DSH profile node_modules 真实拷贝、无自动同步；改完两边同步 + 重启 DSH。