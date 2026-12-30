# SANVIST 本地 H5 网页测试操作指引

## 1. 手动登录测试站

1. 在 Chrome 打开 [SANVIST 测试工作台](https://test-cn.sanvist.com/sub/mysany?mysany=%2Fstandard%2Fworkbench)，输入测试账号和密码，按页面提示完成滑块验证。
2. 进入工作台后，确认右上角的用户和当前公司。需要切换公司时，先切换并等待页面加载完成，再从同一次登录会话取下面三个值。
3. 按 macOS 的 `⌘ + ⌥ + I` 或 Windows 的 `F12` 打开开发者工具。后续取值都在测试站的标签页完成。

## 2. 从开发者工具读取三个值

### 图一 · 从「应用」读取公司和用户 ID

1. 选择 **应用（Application）→ 存储空间 → 本地存储空间（Local Storage）→ https://test-cn.sanvist.com**。如果顶部看不到「应用」，从 `»` 菜单展开。
2. 在过滤框搜索 `companyId`，复制这一行的值。图一中当前公司的 ID 是 `69`。
3. 将过滤框内容换成 `userInfo`，选中这一行，在下方对象预览中找到顶层 `userId`。图一中为 `47`。同一对象里的 `tenantList` 列出可选公司，取用户 ID 时看顶层 `userId`。
4. 搜索 `access_token` 可以看到当前登录的原始 token，供下一步核对。

![图一：在本地存储空间查看 companyId 和 userInfo.userId](docs/web-test/local-storage.png)

### 图二 · 从「网络」复制完整的 Authorization

1. 打开 **网络（Network）→ Fetch/XHR**，点击左侧 **项目管理**。如果已在项目列表页，刷新页面触发请求。
2. 在过滤框输入 `company-project/list`，点击名称类似 `list?page=0&size=10` 的 **GET** 请求。图二中的请求路径为 `/device/v1/2/69/company-project/list?page=0&size=10`，其中 `69` 应与当前 `companyId` 一致。
3. 打开 **标头（Headers）→ 请求标头（Request Headers）**，找到 `Authorization`，复制整段值，包含开头的 `Bearer` 和一个空格。粘贴时只取值，去掉字段名。前缀后的内容应与图一的 `access_token` 一致。
4. 若取自本地存储的 `access_token` 或请求头的 `Access_token`，在原始值前补一次 `Bearer `。两处 token 不一致时刷新页面，以最新成功请求的 `Authorization` 为准。

![图二：在项目列表请求的标头中查看 Authorization](docs/web-test/authorization.png)

## 3. 填入 App.vue

打开 [src/App.vue](src/App.vue)，搜索下表中的常量，逐项替换现有字符串的内容并保存。首次修改前记下原有配置，便于测试后恢复。

| 浏览器中的来源 | App.vue 常量 | 填写格式 |
| --- | --- | --- |
| 请求标头 `Authorization` | `LOCAL_AUTHORIZATION_FALLBACK` | `'Bearer <本次访问令牌>'` |
| 本地存储 `companyId` | `LOCAL_COMPANY_ID_FALLBACK` | `'69'` |
| 本地存储 `userInfo` 中的 `userId` | `LOCAL_USER_ID_FALLBACK` | `'47'` |

两个 ID 为截图示例，切换账号或公司后请重新核对。普通浏览器启动时使用本地兜底值。宿主提供的鉴权信息优先，启动参数也可覆盖公司和用户 ID。`LOCAL_USER_ID_FALLBACK` 用于 COS 请求的 `X-User-Id`。若需让聊天用户状态也使用该 ID，可按下一步在启动地址中传入 `userId`。

## 4. 启动本地 H5

在项目根目录执行。建议使用 Node.js 22，首次安装依赖时运行 `npm ci`。

检查 [开发环境配置](.env.development) 中的 `VITE_AI_QUESTION_BASE_URL`。当前默认指向 DSH。若本次联调使用截图所在的测试网关，可在终端运行以下命令，仅为这次启动指定项目已有的测试地址。

```bash
VITE_AI_QUESTION_BASE_URL='https://sanvist-api-test.sany.com.cn/assistant' npm run dev:h5 -- --host 127.0.0.1
```

若使用项目默认网关，运行 `npm run dev:h5 -- --host 127.0.0.1`。打开终端显示的 **Local** 地址。以端口 `5173` 为例，直接打开 `http://127.0.0.1:5173/` 可验证本地兜底配置。需要指定聊天用户时，打开 `http://127.0.0.1:5173/#/pages/index/index?userId=47`。

## 5. 验证和收尾

1. 在本地 H5 标签页打开 **网络 → Fetch/XHR**，刷新页面。选择一条业务请求，确认目标网关、`Authorization` 和 `companyId` 与预期一致，检查业务响应是否成功。
2. 打开带 COS 图片的历史会话，选择 `POST /tools/cos/presigned/download/batch`，确认请求标头中 `X-User-Id` 为当前用户 ID，请求体为对象键数组。图片下载完成后应替换流光占位，视频首帧就绪后应显示画面。
3. 遇到 `401` 时，在测试站重新登录，复制最新成功请求的完整 `Authorization`，更新常量并完整刷新本地页。遇到 `403` 时，核对当前公司、账号和角色权限。若 ID 与预期不符，检查页面地址中的启动参数。
4. 测试结束后按 `Ctrl+C` 停止开发服务，恢复本次临时修改的常量。提交代码或打包前检查 `src/App.vue`，避免将本次登录令牌带入仓库或发布包。
