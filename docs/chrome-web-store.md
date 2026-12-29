# Chrome Web Store 上架资料

开发者后台：https://chrome.google.com/webstore/devconsole 。下面每节对应后台的一个页面，`>` 引用块里的英文可以直接粘贴。

商店版带 `debugger` 权限（完整构建），会进入人工深度审核。

## 打包

```bash
pnpm compile && pnpm test
pnpm zip            # .output/browser-helper-lite-<version>-chrome.zip
pnpm store:assets   # docs/store/ 下的截图和宣传图（先 pnpm screenshots 可刷新原图）
```

上传 `pnpm zip` 的产物。不要上传 `test:e2e` 或 `eval` 构建出的包（`.output-e2e`），它们在安装时就授予了所有网站权限。

商店安装的副本有 `update_url`，`updatedByChrome()` 为真，所以不会去 GitHub 查更新，设置页也不显示"更新"一栏，不需要单独的构建开关。

## Store listing

**名称、简介**：从 `_locales/*/messages.json` 的 `extName`、`extDescription` 自动读取。

**分类**：Productivity

**语言**：English（另有 zh_CN、es、fr 本地化）

**图片**（`docs/store/`）：
- 截图：`screenshot-1-agent.png`、`screenshot-2-chat.png`、`screenshot-3-settings.png`（1280×800）
- 小宣传图：`promo-small-440x280.png`
- 图标：包里的 128×128，不用另外上传

**官网**：https://github.com/ethanzhrepo/browser-helper-lite

**支持网址**：https://github.com/ethanzhrepo/browser-helper-lite/issues

**详细描述（English）**

> An AI assistant in Chrome's side panel that works with the model and API key of your choice. It answers questions about the page you are on and, on sites you allow, clicks, types and navigates for you, asking first before anything risky.
>
> ANY MODEL, YOUR OWN KEY
> OpenAI, Anthropic, Google Gemini, DeepSeek, and any OpenAI-compatible API (Qwen, Kimi, GLM, OpenRouter, Groq, Ollama, LM Studio and more). There is no account and no subscription: you pay your provider directly.
>
> CHAT ABOUT PAGES
> Summaries and comparisons of the page you are on, or of other tabs with @. Markdown with code, math and diagrams. Mark a part of the page to ask about it. Speak your question and have the reply read aloud.
>
> ACTS ON WEBSITES
> Searches, clicks, types, scrolls and opens tabs to finish a task. Hands CAPTCHAs and logins back to you. On canvas apps, maps and unlabeled buttons it can look at a screenshot and click by position.
>
> YOU STAY IN CONTROL
> Three modes: Query (read only), Auto (asks before payments, deletions and other high-risk steps) and Manual approval (asks before every change), plus per-site rules. Pause, stop or take over at any time. Site access is granted per site, or for all sites, only when you choose.
>
> SHOPPING
> On a product page, compare prices at other stores by what you would pay delivered, sum up the reviews, find what owners say on forums, or check whether a discount is real. It never places an order.
>
> RESEARCH AND WATCHES
> Read a dozen sources side by side and compare them in a table you can export as CSV. Watch a page ("tell me when this drops below $20") and get a notification when it changes, or have it looked at once, later ("check this in 10 minutes").
>
> SKILLS
> Eighteen built-in skills for shopping, reading, filling in forms and more, in the open Agent Skills format. Write your own or install one, then call it by name after a slash.
>
> PRIVATE BY DESIGN
> No server of its own: conversations stay in your browser, and requests go straight to the provider you configure. Hidden page text never reaches the model, and links that would carry your data out need your approval.
>
> Open source (Apache-2.0): https://github.com/ethanzhrepo/browser-helper-lite
>
> While the assistant acts on a page, Chrome shows a "started debugging this browser" bar: the extension uses Chrome's debugger API to send real mouse and keyboard input.

**详细描述（简体中文，在后台切换到 zh_CN 后填写）**

> Chrome 侧边栏里的 AI 助手，使用你自己选的模型和 API Key。它能回答当前网页的问题；在你允许的网站上，还能替你点击、输入、翻页，遇到有风险的操作会先问你。
>
> 任意模型，自带 Key
> 支持 OpenAI、Anthropic、Google Gemini、DeepSeek，以及任何 OpenAI 兼容接口（通义千问、Kimi、智谱 GLM、OpenRouter、Groq、Ollama、LM Studio 等）。无需注册，无需订阅，费用直接付给模型服务商。
>
> 围绕网页提问
> 总结、比较当前网页，用 @ 引用其他标签页。支持 Markdown、代码、公式和图表。可以框选网页的一部分来提问，也可以语音提问、朗读回答。
>
> 替你操作网站
> 搜索、点击、输入、滚动、打开标签页，把任务做完；遇到验证码和登录交还给你。在画布应用、地图和没有文字的按钮上，它会看截图，按位置点击。
>
> 一切由你掌控
> 三种模式：只读、自动（付款、删除等高风险操作前先问你）、手动批准（每次改动都先问你），还可以按网站设置规则。随时暂停、停止或接手。网站权限由你按站点或全部授予。
>
> 购物
> 在商品页一键比价（按到手价）、汇总评价、查看论坛上的真实口碑、判断折扣真假。它不会替你下单。
>
> 调研与盯页面
> 同时阅读十几个来源，整理成可导出 CSV 的对比表。盯住一个页面（"降到 100 元以下告诉我"），有变化时通知你；也可以过一会儿只看一次（"10 分钟后帮我看看"）。
>
> 技能
> 内置 18 个技能，涵盖购物、阅读、填表等，采用开放的 Agent Skills 格式。可以自己写，也可以安装别人的，输入斜杠加名称即可调用。
>
> 隐私
> 没有自己的服务器：对话保存在你的浏览器里，请求直接发给你配置的服务商。网页里的隐藏文字不会交给模型，可能带走你数据的链接需要你批准。
>
> 开源（Apache-2.0）：https://github.com/ethanzhrepo/browser-helper-lite
>
> 助手操作网页时，Chrome 会显示"已开始调试此浏览器"的提示条：扩展通过 Chrome 的 debugger API 发送真实的鼠标和键盘输入。

## Privacy practices

**Single purpose**

> An AI assistant in the side panel that uses the user's own model provider and API key to answer questions about web pages and, on sites the user allows, to carry out tasks on them with the user's approval.

**Permission justifications**

| 权限 | 粘贴内容 |
|---|---|
| sidePanel | > The assistant's interface lives in Chrome's side panel, opened per tab from the toolbar button or the keyboard shortcut. |
| storage | > Stores the user's settings, model connections, API keys and conversations locally in the browser. Nothing is stored on a server. |
| scripting | > Reads the text of the page the user asks about, and performs the clicks, typing and scrolling the user asked for, on sites the user has granted access to. |
| activeTab | > Lets the assistant read the current page when the user opens the panel or uses the right-click menu, without asking for access to every site. |
| tabs | > Reads the titles and addresses of the user's tabs so they can be referenced with @, and opens, switches and closes tabs while carrying out a task the user requested (for example comparing prices on several stores). |
| tabGroups | > Groups the tabs the assistant opens for a task so the user can see and close them together, and keeps the tabs of watched pages in one collapsed group. |
| notifications | > Notifies the user when a watched page changes, or when a task running in another tab is waiting for the user's approval. |
| alarms | > Wakes the extension on the schedule the user chose to look at a watched page again (for example a price the user is waiting to drop). |
| contextMenus | > Adds "Ask about the selection", "Summarize this page" and an item for asking about a part of the page to the page's right-click menu. |
| favicon | > Shows the icons of the user's tabs through Chrome's local favicon service, so the extension's pages never load images from the web. |
| debugger | > Used only while the assistant carries out a task the user asked for, on a site the user granted access to: it sends real mouse and keyboard input through the Chrome DevTools Protocol, because many sites ignore simulated JavaScript events, and takes screenshots of the tab for the model when page text is not enough. Chrome shows its "started debugging this browser" bar the whole time, and the extension detaches when the task ends. The user approves risky steps (payments, deletions, posts) before they happen. |
| Host permission | > Requested at run time as an optional permission, per site or for all sites, only when the user chooses. The assistant needs it to read pages and act on them in the tabs where the user gives it a task. |

**Remote code**：选 **No, I am not using remote code**。

> All code is bundled in the package; the extension pages' CSP is `script-src 'self'`. Skills are plain-text instructions (Markdown) for the model and are never executed.

**Data usage**：勾选下面这些（"收集"指数据离开设备，即使发给的是用户自己选的服务商）：

| 类别 | 勾选 | 原因 |
|---|---|---|
| Personally identifiable information | 否 | 不主动收集 |
| Health information | 否 | |
| Financial and payment information | 否 | 付款页不会自动截图，文字里的卡号会去掉 |
| Authentication information | **是** | API Key 发给用户选的模型服务商 |
| Personal communications | **是** | 用户和助手的对话发给模型服务商 |
| Location | **是** | 按 IP 查国家（api.country.is），并把国家告诉模型 |
| Web history | **是** | 读到的网页地址、标签页标题发给模型 |
| User activity | 否 | 不记录用户的点击和按键 |
| Website content | **是** | 网页文本和截图发给模型 |

三条声明全部勾选：
- I do not sell or transfer user data to third parties, outside of the approved use cases
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose
- I do not use or transfer user data to determine creditworthiness or for lending purposes

**Privacy policy URL**

> https://github.com/ethanzhrepo/browser-helper-lite/blob/main/PRIVACY.md

## Test instructions（给审核员）

没有配置模型时，扩展什么也做不了，审核员很可能因此判定"功能不可用"而拒绝。建议准备一个余额很少、可以随时作废的 API Key（例如 DeepSeek），审核通过后作废。

> 1. Click the toolbar icon (or press Alt+Shift+H) to open the side panel. Settings open on first install.
> 2. Under Settings › Model providers, click Add connection, choose DeepSeek and paste this key: <KEY>
> 3. Open any article, e.g. https://en.wikipedia.org/wiki/Espresso, open the panel and ask "Summarize this page".
> 4. To see it act on a site, ask "Search Wikipedia for coffee roasting and open the first result". Chrome asks for site access first; while it acts, Chrome shows its debugging bar.

## Distribution

- Visibility：Public（或先 Unlisted 试水）
- Regions：All regions
- 提交前确认交易者（trader）声明

## 以后发新版本

改 `package.json` 版本号，然后 `pnpm zip`，在后台 Package 页上传新包，再提交审核。也可以用 `pnpm wxt submit init` 配好 Chrome Web Store API 凭据，以后用 `pnpm wxt submit --chrome-zip .output/browser-helper-lite-<version>-chrome.zip` 自动提交。新增权限会重新审核，已安装的用户需要重新确认。
