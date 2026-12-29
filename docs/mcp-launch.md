# 开放 MCP 服务前要做的事

> 状态：暂不开放（2026-12-24 决定）。代码、测试和桥接程序都保留，默认构建不包含这个功能：设置里没有 MCP 栏目，右键菜单没有共享项，没有审批页面，也不能连接本机端口；以前打开过的，或备份里写着开启的，都视为关闭。

设计见 [mcp-design.md](mcp-design.md)，审计见 [2026-12-14-mcp-audit.md](security/2026-12-14-mcp-audit.md)。

## 开发时使用

```bash
ENABLE_MCP_BRIDGE=true pnpm dev     # 或 pnpm build
pnpm test:e2e:mcp                   # 带 MCP 构建，跑它的端到端测试
```

`pnpm test:e2e` 测的是不带 MCP 的默认构建，其中有一项检查 MCP 确实看不到、打不开。

## 开放步骤

1. 用真实的 Claude Code、Codex 连日常使用的 Chrome 试一遍。
2. `wxt.config.ts` 里把 `enableMcpBridge` 改回默认开启（`!== 'false'`）。用户仍要自己在设置里打开。
3. 恢复下面的政策和商店文案：在仓库根目录运行 `git apply docs/mcp-launch.md`，再把 `PRIVACY.md` 的生效日期改成发布那天。
4. 升 `packages/mcp-bridge` 的版本号（`package.json` 和 `src/config.ts` 的 `BRIDGE_VERSION`）并发布到 npm。npm 上的 0.1.0 不含 2026-12-24 的修复。
5. 再发布扩展。商店审核可能会追问“单一用途”和 `debugger` 权限。

还可以先做：Agent 空闲一段时间后自动释放标签页。现在浮条、Chrome 的调试提示条和标签页占用会留到会话结束。

## 政策和商店文案

```diff
--- a/PRIVACY.md
+++ b/PRIVACY.md
@@ -9,11 +9,12 @@
 - The developer runs no server for this extension and receives none of your data: no account, no analytics, no telemetry, no ads.
 - Your settings, API keys and conversations are stored in your browser.
 - What leaves your device goes to services **you** choose (your model provider, your search provider), because the feature you used needs it. The sections below list every case.
+- Other AI agents on your computer can use your browser through the extension only if you turn that on. It is off by default.
 - Nothing is sold, and nothing is used for advertising, credit or lending decisions, or any purpose other than the features you use.
 
 ## What is stored on your device
 
-Settings, model connections and their API keys, conversations, pages you attach, pictures kept for the replay, parts of pages you mark, installed skills, watches and site rules. They stay in the extension's storage in your browser. API keys are never exposed to web pages. Deleting a conversation erases its messages and the pages attached to them; Settings › Data erases everything. An export is encrypted with a password you choose (AES-256-GCM, key from PBKDF2-SHA-256), and API keys are exported only in an encrypted file.
+Settings, model connections and their API keys, conversations, pages you attach, pictures kept for the replay, parts of pages you mark, installed skills, watches and site rules. They stay in the extension's storage in your browser. API keys are never exposed to web pages. Deleting a conversation erases its messages and the pages attached to them; Settings › Data erases everything. An export is encrypted with a password you choose (AES-256-GCM, key from PBKDF2-SHA-256), and API keys are exported only in an encrypted file. What the MCP server keeps is described [below](#external-ai-agents-mcp-server).
 
 ## What is sent, and to whom
 
@@ -35,9 +36,23 @@
 
 **Update check** (copies installed from GitHub only): once a day the extension asks GitHub for this project's latest release number. The request carries nothing about you, and you can turn it off under Settings › About. Copies installed from the Chrome Web Store are updated by Chrome and never make this request.
 
+## External AI agents (MCP server)
+
+You can let AI agents on your computer, such as Claude Code, Codex, Cursor or Antigravity, use your browser through the extension. This is off until you turn it on under Settings › MCP Server, and turning it off disconnects them at once.
+
+**How they connect.** The agent starts `browser-helper-mcp`, a small open-source program from this repository that you install from npm. The extension connects to it at 127.0.0.1, an address only your own computer can reach, and both sides must prove that they know a pairing token. The program passes page content only to the agent, sends nothing to the developer, and does not write page content to disk. Downloading it from npm is a request to npm, under npm's privacy policy.
+
+**What the agent receives.** For the tabs it may use: their addresses and titles, the text of their pages, screenshots it asks for, and the results of its actions. Card numbers and common formats of keys and tokens are removed from text. They cannot be removed from a screenshot, so a page the extension recognizes as sensitive (such as account security or payment settings), or one with a password or one-time code field, is captured only after you approve it.
+
+**Where it goes from there.** The agent handles what it receives under its own terms, and usually sends it to its own model provider. The extension has no control over that. Connect only agents you trust, and read their privacy policies.
+
+**Which tabs.** By default, only tabs the agent opens itself and tabs you share from the page's right-click menu. A shared tab stops being shared when it goes to another site. Under Settings › MCP Server you can also allow the tab you are looking at, or all tabs. Your site rules, Chrome's site access and the approval of high-risk steps apply to agents as well.
+
+**What is kept.** A list of up to 200 recent calls (which agent, which tool, the site and target, the time and the result) and the list of shared tabs, both until you quit Chrome. The pairing token is kept in the extension's storage and, after setup, in `.browser-helper-lite/mcp.json` in your home folder, readable by your user account only. Neither the calls nor the token are part of an export. Settings › Data erases what the extension keeps; delete the file yourself when you no longer use the program.
+
 ## Permissions
 
-The extension asks Chrome for site access at run time, per site or for all sites, and only reads or acts on a page for a request you make or a watch you set up. When it uses Chrome's debugger API to send real mouse and keyboard input, Chrome shows a "started debugging this browser" bar.
+The extension asks Chrome for site access at run time, per site or for all sites, and only reads or acts on a page for a request you make, a watch you set up, or an agent you connected. When it uses Chrome's debugger API to send real mouse and keyboard input, Chrome shows a "started debugging this browser" bar.
 
 ## Children
 
--- a/SECURITY.md
+++ b/SECURITY.md
@@ -26,17 +26,24 @@
 - 网页内容让助手把你的数据发出去（网址、图片、搜索词、表单等），而没有经过确认
 - 侧边栏或设置页加载了远程内容，或者绕过了扩展页面的 CSP
 - 带 Key 的请求走了明文 HTTP（发往本机的除外）
+- MCP 服务或本地桥接程序 `browser-helper-mcp` 的防护被绕过：没有配对密钥的程序或网页连了上来或拿到了密钥，外部 Agent 看到或操作了授权范围以外的标签页，绕过了网站规则或你的确认，或者在你停止、断开之后还能继续操作
 
 下面这些通常不算，或者已经是已知限制：
 
 - [docs/security/README.md](docs/security/README.md)「还没做到的，以及建议」里列出的限制，例如规则识别会漏、截图里的敏感信息过滤不掉。能明显绕过某一层防护的新方法仍然欢迎报告
 - 需要先控制你的电脑、Chrome 配置或安装恶意扩展才能利用的问题
 - 模型供应商或搜索服务自身的问题
+- 你自己接入的外部 Agent 怎样使用它在授权范围内拿到的内容。扩展管不到这一步，请只接入信任的 Agent
+- 以你的系统账户运行的恶意程序读取 `~/.browser-helper-lite/mcp.json` 里的配对密钥。怀疑泄露时，在「设置 › MCP 服务」重新生成密钥，再重新运行 `setup`
 - 自动模式按设计自动执行的 L1、L2 操作
 
+## 隐私
+
+扩展保存哪些数据、发给谁，见[隐私政策](PRIVACY.md)（英文）。MCP 服务默认关闭；开启后，你接入的外部 Agent 会收到授权范围内的网页内容，并按它自己的条款处理，通常会发给它的模型供应商。
+
 ## 支持的版本
 
-只修复最新发布的版本。
+只修复最新发布的版本，包括扩展和 npm 上的 `browser-helper-mcp`。
 
 ---
 
@@ -48,8 +55,10 @@
 
 Please include the affected version or commit, steps to reproduce (ideally a page that triggers the issue), and the impact as you see it. This is a personally maintained project with no fixed response time, but reports are acknowledged as soon as possible. Please keep details private until a fix is released; fixes are recorded in [docs/security/](docs/security/README.md), with credit if you wish.
 
-In scope: anything that lets a web page, a page script or another extension read API keys, conversations or settings; make the assistant perform an action that needs your approval without it, or bypass modes and site policies; send your data out (URLs, images, search queries, forms) without approval; make extension pages load remote content or bypass their CSP; or send a keyed request over plain HTTP to a non-local host.
+In scope: anything that lets a web page, a page script or another extension read API keys, conversations or settings; make the assistant perform an action that needs your approval without it, or bypass modes and site policies; send your data out (URLs, images, search queries, forms) without approval; make extension pages load remote content or bypass their CSP; or send a keyed request over plain HTTP to a non-local host. For the MCP server and its local bridge, `browser-helper-mcp`: anything that lets a program or web page without the pairing token connect or obtain the token, or lets a connected agent reach tabs outside the scope you set, get around site policies or approvals, or keep acting after you stopped or disconnected it.
 
-Usually out of scope: the known limitations listed in [docs/security/README.md](docs/security/README.md) (new ways to clearly defeat one of the defenses are still welcome), issues that require control of your computer, Chrome profile or a malicious extension, problems in model or search providers themselves, and L1/L2 actions that Auto mode performs by design.
+Usually out of scope: the known limitations listed in [docs/security/README.md](docs/security/README.md) (new ways to clearly defeat one of the defenses are still welcome), issues that require control of your computer, Chrome profile or a malicious extension, problems in model or search providers themselves, L1/L2 actions that Auto mode performs by design, what an agent you connected does with content it was allowed to read, and malicious programs running under your own system account that read the pairing token from `~/.browser-helper-lite/mcp.json` (if you suspect that, regenerate the token under Settings › MCP Server and run `setup` again).
 
-Only the latest release receives fixes.
+What the extension stores and sends is described in the [privacy policy](PRIVACY.md). The MCP server is off by default; once it is on, agents you connect receive page content from the tabs you allow and handle it under their own terms.
+
+Only the latest release receives fixes, for the extension and for `browser-helper-mcp` on npm.
--- a/docs/chrome-web-store.md
+++ b/docs/chrome-web-store.md
@@ -58,6 +58,9 @@
 > SKILLS
 > Eighteen built-in skills for shopping, reading, filling in forms and more, in the open Agent Skills format. Write your own or install one, then call it by name after a slash.
 >
+> WORKS WITH YOUR OTHER AI AGENTS (OPTIONAL)
+> Let agents on your computer, such as Claude Code, Codex or Cursor, use your browser through a local MCP server. It is off until you turn it on. Agents see only the tabs they open and the ones you share, unless you allow more, and your site rules and approvals apply to them too. It needs browser-helper-mcp, a small open-source program you install from npm.
+>
 > PRIVATE BY DESIGN
 > No server of its own: conversations stay in your browser, and requests go straight to the provider you configure. Hidden page text never reaches the model, and links that would carry your data out need your approval.
 >
@@ -90,6 +93,9 @@
 > 技能
 > 内置 18 个技能，涵盖购物、阅读、填表等，采用开放的 Agent Skills 格式。可以自己写，也可以安装别人的，输入斜杠加名称即可调用。
 >
+> 让其他 AI Agent 使用浏览器（可选）
+> 通过本机的 MCP 服务，让 Claude Code、Codex、Cursor 等 Agent 使用你的浏览器。默认关闭，由你开启。除非你放宽范围，Agent 只能看到它自己打开的标签页和你共享的标签页，网站规则和操作确认对它同样有效。需要从 npm 安装开源小程序 browser-helper-mcp。
+>
 > 隐私
 > 没有自己的服务器：对话保存在你的浏览器里，请求直接发给你配置的服务商。网页里的隐藏文字不会交给模型，可能带走你数据的链接需要你批准。
 >
@@ -101,28 +107,28 @@
 
 **Single purpose**
 
-> An AI assistant in the side panel that uses the user's own model provider and API key to answer questions about web pages and, on sites the user allows, to carry out tasks on them with the user's approval.
+> An AI assistant in the side panel that uses the user's own model provider and API key to answer questions about web pages and, on sites the user allows, to carry out tasks on them with the user's approval. The user can also let AI agents on their own computer do this through the same assistant tools, site rules and approvals (off by default).
 
 **Permission justifications**
 
 | 权限 | 粘贴内容 |
 |---|---|
 | sidePanel | > The assistant's interface lives in Chrome's side panel, opened per tab from the toolbar button or the keyboard shortcut. |
-| storage | > Stores the user's settings, model connections, API keys and conversations locally in the browser. Nothing is stored on a server. |
-| scripting | > Reads the text of the page the user asks about, and performs the clicks, typing and scrolling the user asked for, on sites the user has granted access to. |
+| storage | > Stores the user's settings, model connections, API keys and conversations locally in the browser, and, if the user turns on the MCP server, its pairing token, the tabs shared with it and a short list of recent calls. Nothing is stored on a server. |
+| scripting | > Reads the text of the page the user asks about, and performs the clicks, typing and scrolling the user, or an agent the user connected, asked for, on sites the user has granted access to. |
 | activeTab | > Lets the assistant read the current page when the user opens the panel or uses the right-click menu, without asking for access to every site. |
-| tabs | > Reads the titles and addresses of the user's tabs so they can be referenced with @, and opens, switches and closes tabs while carrying out a task the user requested (for example comparing prices on several stores). |
-| tabGroups | > Groups the tabs the assistant opens for a task so the user can see and close them together, and keeps the tabs of watched pages in one collapsed group. |
-| notifications | > Notifies the user when a watched page changes, or when a task running in another tab is waiting for the user's approval. |
-| alarms | > Wakes the extension on the schedule the user chose to look at a watched page again (for example a price the user is waiting to drop). |
-| contextMenus | > Adds "Ask about the selection", "Summarize this page" and an item for asking about a part of the page to the page's right-click menu. |
+| tabs | > Reads the titles and addresses of the user's tabs so they can be referenced with @, and opens, switches and closes tabs while carrying out a task the user requested (for example comparing prices on several stores). If the user turns on the MCP server, connected agents can list and use the tabs the user allows. |
+| tabGroups | > Groups the tabs the assistant or a connected agent opens for a task so the user can see and close them together, and keeps the tabs of watched pages in one collapsed group. |
+| notifications | > Notifies the user when a watched page changes, or when a task running in another tab or a connected agent is waiting for the user's approval. |
+| alarms | > Wakes the extension on the schedule the user chose to look at a watched page again (for example a price the user is waiting to drop). If the user turns on the MCP server, also restores the connection to the program on the user's computer after Chrome suspends the extension. |
+| contextMenus | > Adds "Ask about the selection", "Summarize this page" and an item for asking about a part of the page to the page's right-click menu, and, if the user turns on the MCP server, an item that shares the tab with connected agents. |
 | favicon | > Shows the icons of the user's tabs through Chrome's local favicon service, so the extension's pages never load images from the web. |
-| debugger | > Used only while the assistant carries out a task the user asked for, on a site the user granted access to: it sends real mouse and keyboard input through the Chrome DevTools Protocol, because many sites ignore simulated JavaScript events, and takes screenshots of the tab for the model when page text is not enough. Chrome shows its "started debugging this browser" bar the whole time, and the extension detaches when the task ends. The user approves risky steps (payments, deletions, posts) before they happen. |
-| Host permission | > Requested at run time as an optional permission, per site or for all sites, only when the user chooses. The assistant needs it to read pages and act on them in the tabs where the user gives it a task. |
+| debugger | > Used only while the assistant, or an AI agent the user connected (off by default), carries out a task the user asked for, on a site the user granted access to: it sends real mouse and keyboard input through the Chrome DevTools Protocol, because many sites ignore simulated JavaScript events, and takes screenshots of the tab for the model when page text is not enough. Chrome shows its "started debugging this browser" bar the whole time, and the extension detaches when the task or the agent's session ends. The user approves risky steps (payments, deletions, posts) before they happen. |
+| Host permission | > Requested at run time as an optional permission, per site or for all sites, only when the user chooses. The assistant needs it to read pages and act on them in the tabs where the user gives it a task, or which the user opens to a connected agent. |
 
 **Remote code**：选 **No, I am not using remote code**。
 
-> All code is bundled in the package; the extension pages' CSP is `script-src 'self'`. Skills are plain-text instructions (Markdown) for the model and are never executed.
+> All code is bundled in the package; the extension pages' CSP is `script-src 'self'`. Skills are plain-text instructions (Markdown) for the model and are never executed. The optional MCP server receives only the names and parameters of a fixed set of tools (open a tab, click, type and so on) from a program on the user's computer at 127.0.0.1; it cannot receive or run code.
 
 **Data usage**：勾选下面这些（"收集"指数据离开设备，即使发给的是用户自己选的服务商）：
 
@@ -134,9 +140,9 @@
 | Authentication information | **是** | API Key 发给用户选的模型服务商 |
 | Personal communications | **是** | 用户和助手的对话发给模型服务商 |
 | Location | **是** | 按 IP 查国家（api.country.is），并把国家告诉模型 |
-| Web history | **是** | 读到的网页地址、标签页标题发给模型 |
+| Web history | **是** | 读到的网页地址、标签页标题发给模型；开启 MCP 后也交给用户接入的 Agent |
 | User activity | 否 | 不记录用户的点击和按键 |
-| Website content | **是** | 网页文本和截图发给模型 |
+| Website content | **是** | 网页文本和截图发给模型；开启 MCP 后也交给用户接入的 Agent |
 
 三条声明全部勾选：
 - I do not sell or transfer user data to third parties, outside of the approved use cases
@@ -155,6 +161,7 @@
 > 2. Under Settings › Model providers, click Add connection, choose DeepSeek and paste this key: <KEY>
 > 3. Open any article, e.g. https://en.wikipedia.org/wiki/Espresso, open the panel and ask "Summarize this page".
 > 4. To see it act on a site, ask "Search Wikipedia for coffee roasting and open the first result". Chrome asks for site access first; while it acts, Chrome shows its debugging bar.
+> 5. Optional, not needed for any of the above: the MCP server (Settings › MCP Server) is off by default. To try it, turn it on, run the setup command shown there in a terminal (needs Node.js 20 or later), paste the pairing token when asked, restart the agent and ask it to open a page.
 
 ## Distribution
 
@@ -163,5 +170,7 @@
 - 提交前确认交易者（trader）声明
 
 ## 以后发新版本
+
+`packages/mcp-bridge` 有改动时，先升它的版本号（`package.json` 和 `src/config.ts` 的 `BRIDGE_VERSION`），发布到 npm，再提交扩展：设置页让用户运行的 `npx -y browser-helper-mcp` 会取 npm 上的最新版（全局安装过这个包的用户除外）。
 
 改 `package.json` 版本号，然后 `pnpm zip`，在后台 Package 页上传新包，再提交审核。也可以用 `pnpm wxt submit init` 配好 Chrome Web Store API 凭据，以后用 `pnpm wxt submit --chrome-zip .output/browser-helper-lite-<version>-chrome.zip` 自动提交。新增权限会重新审核，已安装的用户需要重新确认。
```
