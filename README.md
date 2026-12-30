# Cindy 伙伴自定义分类 / 分组（提案 + 前端注入原型）

为 Cindy 桌面端的侧边栏「伙伴」区域增加**自定义分类 / 分组**能力：可以把伙伴分为「工作组」「生活」等类别，按分类分组展示、折叠、持久化保存。

本仓库包含一份完整的产品说明、前端注入脚本与样式、补丁应用 / 恢复工具，以及自动化验证脚本，用于向 Cindy 开发者提出功能需求，也作为原生实现或 UI 扩展点的参考。

## 为什么需要这个功能

当前 Cindy 的伙伴列表是平铺的，只支持置顶 / 隐藏 / 复制 / 删除，没有分类或标签。伙伴多了以后，用户无法在不改名称、不建群聊的前提下，把「工作伙伴」和「生活伙伴」分开管理。而「群聊」是独立会话空间，不是侧边栏的分类，无法代替分组功能。

## 功能清单

- 侧边栏「伙伴」标题栏增加「分类」入口，打开「伙伴分类管理」弹窗
- 自定义分类：新增、重命名、删除、上移 / 下移、修改颜色
- 给任意伙伴分配分类，支持「未分类」
- 侧边栏按分类分组显示，分类标题可折叠 / 展开并显示数量
- 分类与伙伴归类保存在渲染进程 `localStorage`（key：`cindy.buddyGroups.v1`）
- 支持配置导出 / 导入 JSON 与恢复默认分类
- 默认预置「工作组」「生活」，并预置 GPT / Gemini → 工作组、Cindy / 包姐 → 生活（可随时调整）

完整的背景、需求、数据模型、验收标准与限制见 [docs/buddy-categories.md](docs/buddy-categories.md)。

## 仓库结构

```
.
├─ README.md
├─ apply.mjs                         # 应用 / 状态 / 移除 / 验证补丁 CLI
├─ payload/
│  ├─ cindy-buddy-groups.js          # 注入渲染进程的脚本（分类、分组、持久化）
│  └─ cindy-buddy-groups.css         # 注入渲染进程的样式
├─ docs/
│  └─ buddy-categories.md            # 伙伴自定义分类说明（产品 / 设计 / 验收）
└─ test/
   ├─ fixture.html                   # 本地界面夹具（模拟侧边栏 DOM）
   └─ verify.mjs                     # 自动化验证脚本
```

## 实现方式

- 不修改 Cindy 的前端 React bundle，只在 `index.html` 中注入一个外部脚本和样式；
- 注入脚本通过 `[data-sidebar-section="teammates"]` 与 `[data-teammate-timestamp]` 定位原生伙伴列表；
- 使用 CSS `order` 重排原生行，并插入分类标题分组，不移动原生 DOM 节点，保留原生点击、右键菜单、置顶、隐藏等交互；
- 分类数据保存在 `localStorage`，不依赖后端或账号同步。

## ⚠️ 重要限制：ASAR 完整性校验

**当前 Cindy 0.1.216 启用了 Electron ASAR 完整性校验（`EnableEmbeddedAsarIntegrityValidation`）。**

- 直接修改安装目录下的 `resources/app.asar`，会导致 Cindy 启动完整性校验失败、无法正常加载，甚至被自动恢复原版。
- 因此本仓库的 `apply.mjs` 已加入 fuse 检测：检测到该校验启用时会**拒绝写入**，避免破坏用户的安装包。
- 换言之，**仅靠外部 `app.asar` 补丁在当前官方构建上不能安全运行**。本仓库更适合作为：
  1. 向 Cindy 官方提出「伙伴自定义分类 / 分组」需求的可交互原型；
  2. 官方在源码中实现该功能时的交互与数据模型参考；
  3. 未来若官方提供 UI 扩展点 / 插件面板能力时的迁移基础。

## 补丁工具用法（实验性）

> 仅在**已关闭 ASAR 完整性校验**或可接受实验风险的环境中尝试；建议先完全退出 Cindy。脚本默认会检测 fuse 并拒绝直接修改当前官方构建。

```powershell
# 查看安装包状态与 fuse 检测结果（只读）
node apply.mjs status

# 应用补丁（自动探测常见安装路径，或 --app "路径\app.asar"）
node apply.mjs apply

# 验证补丁完整性
node apply.mjs verify

# 移除补丁（保留 localStorage 分类数据）
node apply.mjs restore

# 用原始备份恢复
node apply.mjs restore --from-backup "backup\app-0.1.216-xxxxxxxxxxxx-original.asar"
```

说明：
- 首次 `apply` 会在 `backup/` 下按版本与哈希保存原始 `app.asar`（备份目录已通过 `.gitignore` 排除，不纳入仓库）。
- `apply` 支持幂等重复执行；官方更新后的新 `app.asar` 也可重新注入（前提是完整性校验不再阻止）。
- 脚本会先写临时文件并校验再替换目标。

## 验证

```powershell
node test/verify.mjs
```

`test/verify.mjs` 会：
- 检查前端注入脚本语法与关键能力（分类、归类、折叠、导入导出、持久化等）；
- 在临时合成的最小 asar 样本上测试首次 `apply`、幂等重复 `apply`、模拟官方更新后重新 `apply`、`restore` 与备份恢复；
- 校验 index.html 注入标记、资源完整性哈希与原始主入口保留。

也可以直接打开 `test/fixture.html` 预览界面（页面内点击「打开分类管理」；`#manage` 可直接打开弹窗）。

## 给 Cindy 开发者的建议

1. 建议在官方源码中把「伙伴分类 / 分组」作为原生能力实现：侧边栏伙伴区支持自定义分类、拖拽 / 选择归类、折叠、排序与持久化。
2. 数据持久化建议使用稳定的伙伴 `id` 而不是显示名称，避免伙伴改名后丢失归类。
3. 若希望允许社区扩展伙伴侧边栏，可考虑提供受支持的 UI 扩展点 / 插件面板挂载能力，而不是让用户修改 `app.asar`。

## License

MIT
