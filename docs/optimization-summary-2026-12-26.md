# 架构优化与安全加固总览（2026-12-26）

本文档概述阅读器完成 **P0–P3 全阶段审查与优化** 后的当前架构基线、安全边界、性能保障与关键不变量，便于后续维护与自动化审查快速对齐现状（替代旧版 `ai-review-2026-11-13.md`）。

---

## 1. 安全边界与配置规范

- **本地服务与路由**（`app/server.py`、`app/routes.py`）：
  - 移除 `GET /api/shutdown`（仅保留 `POST` + 严格本机来源校验）；所有写路由实施请求体字节上限与非负 `Content-Length` 校验；拒绝 UNC/设备路径与 `HEAD` 写盘；静态目录校验仅作用在相对 Web 根路径，避免祖先目录名误触发 403；停机流程加单次进入锁防止并发早退遗留子进程。
  - Windows 窗口管理与关闭（`window_service.py`、`browser_close.py`、`console.py`）使用独立 `WinDLL` 避免污染全局 `ctypes.windll`，隐藏后台 Web Chat 预热窗口不出现在置顶列表。
- **XeLaTeX / TikZ 编译沙箱**（`app/services/tikz_compiler.py`）：强制 `openin_any=p`、`openout_any=p`、`shell_escape=f` 与危险 TeX 原语拦截，限制递归深度与请求/输出体积。
- **前端防 XSS 与安全渲染**（`note-sidebar.js`、`mindmap.js`、`chat.js`、`tools/snippet_manager/storage.py`）：
  - 页码键与颜色值严格白名单校验；移除内联 `onclick` 拼接；AI Markdown 图片仅允许安全的 `data:image/*;base64`，外部图片链接降级为普通可点击链接。
  - 速录管理器禁止外部导入 `is_function` 任意 JS 代码，正则导出转义控制字符与换行。
- **凭证与脱敏**（`cloud_sync.py`、`tools/api_manager/*`、`tex/latex_ocr.py`）：
  - 全链路统一**先脱敏、再截断**；云同步强制 HTTPS `api_base`（仅回环调试允许 HTTP）、禁用自动重定向、校验仓库目录前缀、Gitee 改用 Header 鉴权。
  - `airtex/web.py` 在空 token 时拒绝监听非回环地址（默认回退 `127.0.0.1`），移除 `ACA-Origin: *`，对 token 改用 `secrets.compare_digest`，首次认证签发 `HttpOnly; SameSite=Strict` 会话 Cookie（HTTPS 下加 `Secure`）。
  - 公开仓库仅保留空密钥模板（`cloud_config.json`、`airtex/config.json`、`tex/config.json`、`.api-manager/settings.example.json`），所有本地真实密钥文件均由 `.gitignore` 忽略。
- **网页版 AI 扩展**（`tools/reader_web_chat/*`、`app/services/web_chat*.py`）：通过 `X-Reader-Root` 握手核验阅读器源，保留原有交互体验不变，仅做 `select` 异常保护、30 MB 图片预算控制与粘贴兜底清空。

---

## 2. 数据完整性与生命周期保障

- **PDF 批注解析**（`annotation-worker.js`、`annotation-loader.js`）：快速尾解析遇间接对象引用（`N 0 R`）自动回退 `pdf-lib` 并通过 `context.lookup()` 解引用，避免重存 PDF 后批注静默丢失；恢复期间早期编辑撤销保持 `mindmap`/`settings` 结构完整。
- **PDF 写盘与首页加载**（`pdf_meta_service.py`、`document.js`、`tools/common_manager.py`）：元数据解压设长度上限，原子写盘补齐 `os.fsync` 与 Windows 锁冲突重试；首页元信息回填覆盖所有已挂载页；恢复冲突按钮防重入。
- **云同步队列**（`cloud-sync.js`）：单调序号防止旧离线快照覆盖较新已同步版本；重连前先查远端状态；`flushHydrate()` 加 `isHydrating` 互斥锁。
- **思维导图真值与图约束**（`mindmap.js`、`mindmap-model.js`）：存在 `pages[]` 时始终以 `activePage.nodes` 为唯一真值来源；`reparentNode`/`demoteNode` 校验树 + `convergeTo` 有向环并在事务内迁移旧侧枝；运行期平移缩放存于内存 `pageViewportCache`，不污染 `state.annotations['mindmap']` 脏状态。

---

## 3. 核心性能优化与关键不变量

- **PDF 渲染与缩放**（`page-window.js`、`pdf-renderer.js`、`annotate.js`、`companion-pdf.js`、`style.css`）：
  - `updatePdfPageDimensions` 加入 0.05px 浮点容差，消除常规缩放倍率下每页重复全量重排；移除 `<head>` 同步阻塞的 `pdf-lib.min.js`；对照小窗消除滚动回流并限并发；清理大面积浮层的 `backdrop-filter: blur()` 合成开销；空闲 Worker 按时回收。
  - **关键层叠不变量**：`#pages-container` 保留 `isolation: isolate`，**切勿在 `.page-wrapper` 上添加 `isolation: isolate`**，否则跨页箭头会被下一页 DOM 遮挡。
- **编辑打字与侧栏**（`latex-preview.js`、`katex-cursor-mapper.js`、`quantum-snippet-engine.js`、`outline-search.js`、`extras.js`、`video.js`）：
  - 公式实时预览加 AST 缓存与二分字形光标定位，移除 `document.body` 全树观察；速录引擎改用尾部切片与动态列表指纹缓存；大纲延迟至解析完成后单次排序；全文搜索设 5,000 条上限；速录侧栏改用 `DocumentFragment` + `IntersectionObserver`；DASH 切换调用 `destroy()` 释放缓冲。
- **内置 AI 对话与 OCR**（`chat.js`、`app/server.py`、`tex/latex_ocr.py`、`dictionary.js`）：
  - 流式渲染按块增量更新保留已渲染 TikZ 节点；历史图片受预算约束；仅按需持久化 `reasoning_content`；前端停止/断连时后端取消上游请求；大于 2 MiB 的 OCR PNG 自动转高质量 JPEG(92)；词典 JSON 校验可展示字段防白板；模型协议表保持面向当前主流模型，不额外兼容已淘汰旧型号。
- **连接手写与 AirTeX**（`airtex/web.py`、`airtex/web/index.html`、`tunnel_service.py`、`phone-handwriting.js`、`formula-input.js`）：
  - `/api/update` 支持增量追加 `appendStrokes` 与局部置入并发新笔合并（`_partial_removals`）；移动端引入离屏静态画布缓存、rAF 合并重绘与 `PointerEvent`/`getCoalescedEvents()`；桌面端自适应视口加迟滞防缓存击穿，WS 正常时退避 HTTP 轮询；`formula-input.js` 复用 `PhoneHandwriting.draw()` 消除重复画布渲染；Tunnelmole 改用 64 KiB 分块 WS 掩码与本地 Keep-Alive 连接池。

---

## 4. 模块化与回归测试基线

- **思维导图拆分**：原 `mindmap.js` 已拆分为 5 个协作文件（按加载顺序）：
  1. `static/js/mindmap-model.js`（纯数据规范化、版本门控迁移、图查询）
  2. `static/js/mindmap-router.js`（贝塞尔避障几何路由）
  3. `static/js/mindmap-svg.js`（分层合流排版与 SVG 连线/预览引擎）
  4. `static/js/mindmap-dock.js`（底部命令栏与内联抽屉渲染）
  5. `static/js/mindmap.js`（面板状态、交互与生命周期控制）
- **专项回归测试入口**：
  - Python：`tests/test_p0_p1_security_and_perf.py`、`tests/test_p2_p3_upgrades.py`、`tests/test_cloud_backend.py` 及 `python -m unittest discover -s tests`
  - 浏览器（Playwright）：`tests/reader-p0-p1-regressions.cjs`、`tests/reader-performance.cjs`、`tests/reader-regression.cjs` 及各模块专项 `.cjs` 套件。
