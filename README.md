# WebDAV 跨域转发器

由 [netnr/workers](https://github.com/netnr/workers) 的 `cors.js` 改造而来，MIT 许可，原作者 netnr，见 [LICENSE](LICENSE)。

**English:** an open CORS relay for WebDAV, with a token and a single-server limit as options, deployed on Cloudflare Pages. Derived from `cors.js` in netnr/workers (MIT).

## 用途

网页脚本受同源策略约束，而 WebDAV 服务器几乎都不返回跨域头，所以普通网页没法直接连它们。转发器部署在 Cloudflare Pages 上，替网页走一趟：

```
网页 → https://<项目名>.pages.dev/<WebDAV 入口>/<路径> → WebDAV 服务器
```

- 不绑定哪一个网页应用：凡是让你自己填服务器地址的网页客户端都能用，「Torn 工作台」网页版是其中一个。
- 不绑定哪一家 WebDAV 服务：想连哪家，就在客户端里把哪家的入口地址接在转发器地址后面。
- 默认是开放的：任何网页都能通过它访问任何 http(s) 服务器，别人也一样能用它，消耗的是你这个项目的免费次数。转发器只转交请求，不保存任何东西；要读写数据，仍然得有 WebDAV 服务器自己的账号密码。
- 想收紧有两道可选的限制：口令（`RELAY_TOKEN`）和只转给一个入口（`UPSTREAM_BASE`）。
- 无状态、不使用任何存储，只用 Pages 的免费额度。

## 行为

1. 路径就是目标：`/<服务器地址>/<路径>` 原样转给这台服务器。路径不是一个 http(s) 地址的，回 403，不联系任何服务器。
2. 设了 `RELAY_TOKEN` 时，路径要以 `/<口令>/` 开头，否则返回 404 纯文本，不联系服务器。
3. 设了 `UPSTREAM_BASE` 时，目标必须是它本身或它下面的路径，否则 403，不联系服务器。
4. 预检（`OPTIONS` 且带 `Access-Control-Request-Method`）由转发器直接回答 204，不转给 WebDAV 服务器。放行
   `GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK`，
   `Allow-Headers` 回显请求的 `Access-Control-Request-Headers`，`Max-Age: 86400`。
5. 来源：没有设置 `ALLOWED_ORIGINS` 时 `Allow-Origin: *`。设置了名单，则名单内的来源被回显，带 `Origin` 却不在名单里的请求（包括预检）一律 403。不带 `Origin` 的请求不检查来源。
6. 其余请求原样转给 WebDAV 服务器：方法、认证、正文不变，跟随重定向。去掉 `host`、`content-length`、`origin`、`cf-*`、`x-forwarded-*`、`x-real-ip`。
   没有正文的请求不带正文转发；64KB 以内的正文先缓冲再转发，更大的保持流式。原因是 Apache 对不带末尾斜杠的集合路径会回 301，而运行时只能靠重发缓冲区来跟随重定向，流不行。
7. 每个响应都带跨域头（`Allow-Origin`、`Allow-Methods`、`Allow-Headers`、`Expose-Headers: *`），包括转发器自己的 403 / 404。状态码、状态文字和 WebDAV 服务器的响应头原样返回，正文保持流式。
8. WebDAV 服务器返回 207 且正文是 XML 时（列目录），把其中指向它自己的 href（入口的路径部分如 `/dav/...`，或完整的 `https://.../dav/...`）改成走转发器的地址，其余 href 不动。
   设了 `UPSTREAM_BASE` 时按它判断，否则按目标所在的主机判断。客户端靠这些 href 找到目录里的条目。不改的话它们会落到转发器上不带口令的路径（404），目录自己还会被列成自己的子项（用 webdav 库实测）。

## 环境变量

三个都是可选的。都不设，就是开放转发：任何网页都能通过它访问任何 http(s) 服务器。

| 变量 | 说明 |
| --- | --- |
| `RELAY_TOKEN` | 设了之后，请求的路径必须以 `/<口令>/` 开头。用 secret 提供，只用字母和数字（也可以带 `-` `_`），建议 24 位以上 |
| `UPSTREAM_BASE` | 设了之后，只转给这个 WebDAV 入口和它下面的路径。不设则路径里写哪家就转给哪家 |
| `ALLOWED_ORIGINS` | 设了之后，只允许这些网页来源使用，逗号分隔，例如 `https://app.example.com,http://192.168.0.10:4173`。不设则不限制 |

## 部署

在本机执行，需要 Node（v24 上验证过）。命令在 cmd 和 Git Bash 里都能用，`::` 开头的是注释，不用输入。

### 先让 wrangler 走代理

会出现这种情况：浏览器能打开 Cloudflare，wrangler 却报 `fetch failed`。原因是 Node 不读 Windows 的系统代理，wrangler 总是直连，而直连 `api.cloudflare.com` 会被间歇性重置（关掉代理软件后也一样，实测有时 8 次里断 3 次）。一条 wrangler 命令要连发好几个请求，断一次整条命令就失败，所以推荐让 wrangler 也走代理。

在终端里设置环境变量，让 wrangler 也走代理。只对当前这个终端窗口有效，端口换成你的代理软件的。

Git Bash：

```bash
export HTTPS_PROXY=http://127.0.0.1:7897
```

cmd：

```bat
set HTTPS_PROXY=http://127.0.0.1:7897
```

设置后 wrangler 会提示 `Proxy environment variables detected`。每开一个新终端都要重新设置。

代理软件开着、只是关掉了「系统代理」开关时也可以这样做：只要它的端口还在监听，`HTTPS_PROXY` 指向它即可。

关掉代理软件让 wrangler 直连有时也能成，但这条线路不稳定，不推荐。

### 步骤

```bat
:: 1. 安装依赖
npm ci

:: 2. 登录 Cloudflare（会打开浏览器）
npx wrangler login

:: 3. 项目名：wrangler.jsonc 里的 "name" 现在是 webdav-relay，想换就改它，下面命令里的名字跟着换
::    它决定地址 https://<项目名>.pages.dev，在所有 Pages 项目里必须唯一，只能用字母、数字和连字符

:: 4. 创建项目。生产分支显式写成 main：不写的话 wrangler 会默认取当前的 git 分支
npx wrangler pages project create webdav-relay --production-branch main

:: 5. 部署到生产地址 https://<项目名>.pages.dev
npm run deploy
```

`npm run deploy` 等于 `wrangler pages deploy --branch main`，目录和项目名取自 `wrangler.jsonc`。不带 `--branch` 时 wrangler 会按当前 git 分支部署，从别的分支部署只会更新预览地址，不更新生产地址。

报 `fetch failed` 是直连线路被重置了，原样重试那一条命令即可；连着两次都这样，就按上面「先让 wrangler 走代理」设置环境变量再试。

部署后检查（curl 请在 cmd 里用，PowerShell 把 `curl` 当成了另一个命令的别名）：

```bat
:: 不带账号去访问网盘，期望 401：请求已经穿过转发器到达网盘，被网盘要求登录
curl -s -o NUL -w "%{http_code}\n" "https://webdav-relay.pages.dev/https://futtsu.teracloud.jp/dav/"
```

刚建好的项目，证书可能要等一两分钟才生效：这时 curl 报 TLS 握手失败，稍等再试。

### 加口令（可选）

设了口令之后，客户端地址要在转发器地址后面先加一段 `/<口令>/`。

```bat
:: 1. 生成口令，直接进剪贴板，不在屏幕上显示。先粘贴到密码管理器里存好，客户端设置要用
node -e "console.log(require('node:crypto').randomBytes(16).toString('hex'))" | clip

:: 2. 设置口令。命令里的 RELAY_TOKEN 照抄，它是变量名，不要换成口令本身
::    出现 Enter a secret value: 后直接粘贴（剪贴板里就是口令）再回车，屏幕不回显
::    口令只在这里输入：不要写在命令行里，也不要出现在贴给别人的终端输出里
::    中途复制过别的东西的话，先粘贴到密码管理器里确认是 32 位字母和数字，不对就重做第 1 步
::    默认只作用于生产环境；想让预览地址也能用，再加 --env preview 执行一次
npx wrangler pages secret put RELAY_TOKEN --project-name webdav-relay

:: 3. 核对：应当只列出 RELAY_TOKEN
npx wrangler pages secret list --project-name webdav-relay

:: 4. 重新部署，然后更新客户端里的地址
npm run deploy
```

`secret put` 在出现 `Enter a secret value:` 之前报 `fetch failed`，说明还没有提交口令，剪贴板里的口令可以接着用。

去掉口令：

```bat
npx wrangler pages secret delete RELAY_TOKEN --project-name webdav-relay
npm run deploy
```

口令存在 Cloudflare 上，设置之后一直有效，直到这样删掉它。只改代码或重新部署都不会让口令消失。

### 只转给一个入口（可选）

把 `wrangler.jsonc` 里 `vars` 的 `UPSTREAM_BASE` 那一行取消注释、填上网盘入口，执行 `npm run deploy`。

## 客户端里填什么

在客户端的 WebDAV 设置里，服务器地址填：

```
https://<项目名>.pages.dev/<WebDAV 入口>
```

- 设了口令的话，在转发器地址后面先加一段 `/<口令>/`。
- 入口就是直连时填的那个服务器地址，末尾斜杠可有可无。
- 用户名、密码（应用密码）、远端根目录和直连时一样。
- 能直连的客户端不用转发器，也不用改：例如带跨域权限的浏览器扩展，继续填 WebDAV 服务器的直连地址。

例如 InfiniCLOUD：`https://webdav-relay.pages.dev/https://futtsu.teracloud.jp/dav/`

任何一家 WebDAV 服务都是这样用，不需要改转发器。入口地址以各家服务的说明为准，例如：

| 服务 | WebDAV 入口 |
| --- | --- |
| InfiniCLOUD | `https://futtsu.teracloud.jp/dav/` |
| Nextcloud | `https://<主机>/remote.php/dav/files/<用户名>/` |
| 坚果云 | `https://dav.jianguoyun.com/dav/` |

转发器不认识任何一家服务，只认地址；其它服务只要按 WebDAV 标准（RFC 4918）应答，原理相同。用转发器实测过的只有 InfiniCLOUD。

## 改动配置

- **换口令**：按「加口令」重新执行第 2 步和第 4 步，然后更新客户端里的地址，以及自己记录口令的地方。
- **加口令、去掉口令**：见「加口令」。
- **`UPSTREAM_BASE`、`ALLOWED_ORIGINS`**：写在 `wrangler.jsonc` 的 `vars` 里，改完执行 `npm run deploy`。
- **`RELAY_TOKEN` 不要写进 `wrangler.jsonc`**，也不出现在任何日志里。口令是网址路径的一部分，所以设了口令的话，不要在 Pages 项目里开启 Workers Logs，它会把请求网址记下来。
- **改项目名**：`https://<项目名>.pages.dev` 这个地址创建后改不了，所以换名字等于新建一个项目。改 `wrangler.jsonc` 里的 `name`，按「步骤」从第 4 步起用新名字重做一遍（设过口令的话新项目要重新设置），客户端里的地址换成新地址，确认能用之后再删旧项目：
  `npx wrangler pages project delete <旧项目名>`，它会要求确认一次。

## 后续更新

改了 `public/_worker.js`、`wrangler.jsonc` 或测试之后，在仓库根目录执行（代理的处理同「部署」）：

```bat
:: 1. 单元测试
npm test

:: 2. 部署。线上地址不变，客户端不用改
npm run deploy
```

每次部署都会替换线上版本，之前的部署会保留，在 Cloudflare 控制台该项目的「Deployments」页里可以回滚到之前的一次。口令是 secret，不在代码里，更新代码不会动到它。

上游 netnr/workers 的更新与转发器无关：转发器已经不再使用它的 `cors.js`，不需要为了转发器去同步。

## 本地开发

什么都不写的话，本地也是开放转发。要在本地试带口令或限定目标的样子，在仓库根目录建一个 `.dev.vars`，一行一个变量：

```
RELAY_TOKEN=本地用的口令
UPSTREAM_BASE=https://example.com/dav/
```

不需要的变量不写即可。`.dev.vars` 已被 `.gitignore` 忽略，不会进 git。不要把口令写进 `wrangler.jsonc`、代码或 README：这些文件会提交到 GitHub。

然后：

```bat
:: 本地地址是 http://localhost:8788/<WebDAV 入口>
npm run dev

:: 单元测试，用 Node 自带的测试器
npm test
```

`npm run dev` 也会读 `wrangler.jsonc` 里的 `vars`。

## 排查

连不上时按现象找原因。下表的提示文字来自「Torn 工作台」网页版，其它客户端的说法不同，原因相同：

| 提示 | 原因 |
| --- | --- |
| 网络请求失败（检查 URL/网络/证书…） | 服务器地址不是以 `http://` 或 `https://` 开头；设了口令但地址里没带或带错；设了 `UPSTREAM_BASE` 而这个入口不在它下面；设置了 `ALLOWED_ORIGINS` 却不含网页的来源；或者 `*.pages.dev` 没连通（偶发 TLS 握手被重置，重试即可） |
| 认证失败（账号或应用密码错误） | WebDAV 服务器的账号或应用密码不对 |
| 探测失败（502） | 转发器连不上 WebDAV 服务器 |

浏览器不告诉网页预检为什么被拒，所以第一种提示用 curl 直接问转发器。把 `<网页来源>` 换成实际值（浏览器地址栏里的协议、主机和端口），整行粘贴到 cmd：

```bat
curl -s -i -X OPTIONS "https://webdav-relay.pages.dev/https://futtsu.teracloud.jp/dav/" -H "Origin: <网页来源>" -H "Access-Control-Request-Method: PROPFIND" -H "Access-Control-Request-Headers: authorization,depth"
```

- `404`：设了口令，但地址里没带，或口令不对
- `403`：地址不是 http(s) 开头；设了 `UPSTREAM_BASE` 而这个入口不在它下面；或这个来源不在 `ALLOWED_ORIGINS` 里
- `204`：转发器这边正常，问题在别处

## Source

- <https://github.com/netnr/workers>
