# 多设备 Codex Cloud Token 统计

一台服务器对应一个 ChatGPT 账号。桌面应用的 **Cloud Token** 页按发起设备汇总已经采集到的 Token，并列出已登记的任务。

## 启动服务器

服务器需要 Node.js 24 和本项目源码。在服务器上用服务进程所属的系统用户运行 `codex login`，登录两台电脑使用的同一 ChatGPT 账号。实时采集需要该登录的本地 `auth.json`。如果 Codex 使用系统凭据库，请为该服务用户单独配置文件式登录存储。

在项目目录安装生产依赖并设置以下环境变量。示例用 Bash 生成应用访问密钥。两台电脑使用同一个访问密钥。

```bash
pnpm install --prod --frozen-lockfile
export CLOUD_USAGE_API_KEY="$(openssl rand -hex 32)"
export CLOUD_USAGE_DB="$PWD/cloud-usage.sqlite"
export CLOUD_USAGE_CODEX_AUTH_FILE="$HOME/.codex/auth.json"
export CLOUD_USAGE_LIVE_CAPTURE=1
pnpm cloud:server
```

服务监听 `127.0.0.1:8918`。可用 `PORT` 修改端口。两台电脑远程访问时，通过现有 HTTPS 反向代理转发至该回环地址。保持访问密钥和 Codex 登录文件独立。访问密钥只用于桌面应用访问你的服务器，Codex 登录文件只由服务器读取并用于连接 OpenAI。应用关闭后需重新输入访问密钥，服务器地址和设备身份会保留。

省略 `CLOUD_USAGE_LIVE_CAPTURE` 可先验证连接和任务登记。启用实时采集后，服务器只尝试连接已登记的新版 Codex Cloud 任务。第三方采集依赖 OpenAI 的内部 Cloud 连接协议。若登录失效，需要在服务器重新登录。

## 两台电脑上的用法

1. 打开 **Cloud Token** 页，填写同一个服务器地址和访问密钥。
2. 在发起 Cloud 任务的那台电脑填写一个好辨认的设备名称，例如「家里电脑」，并在任务运行时登记新版 Cloud 链接或线程 UUID。
3. 两台电脑都能看到相同的共享报表。同一任务重复登记会保留原设备归属。换另一台电脑继续同一任务，后续采集到的 Token 仍计入原设备。

## 采集范围

采集器只尝试连接最近活动、有进行中轮次、没有未完成目标且队列为空的登记任务。连接时会用 `thread/resume`，如果任务恰好结束且此间产生了排队消息，Cloud 可能发出排队消息。采集器不会重复发送结果未知的恢复请求。

页面显示线程已观察到的累计计数。计数器重置、漏采轮次或独立子代理都会影响覆盖。缺少 Token 事件的任务显示「暂无采集数据」。在任务结束后才登记的历史记录无法保证补采。
