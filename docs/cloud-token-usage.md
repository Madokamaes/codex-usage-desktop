# 多设备 Codex Cloud Token 统计

桌面应用的 **Cloud Token** 页按发起设备汇总已采集的 Token。在线的桌面应用连接 Codex Cloud，服务器保存任务归属、协调采集并同步 Token 数。

## 启动服务器

服务器需要 Node.js 24，以及 `scripts/cloud-usage-server.mjs` 和 `scripts/cloud-usage-store.mjs`。从项目目录启动时，示例用 Bash 生成同步服务访问密钥。两台电脑使用同一个访问密钥。

```bash
export CLOUD_USAGE_API_KEY="$(openssl rand -hex 32)"
export CLOUD_USAGE_DB="$PWD/cloud-usage.sqlite"
node scripts/cloud-usage-server.mjs
```

服务监听 `127.0.0.1:8918`。可用 `PORT` 修改端口。远程电脑通过 SSH 本地转发或已有的 HTTPS 反向代理访问该地址。SQLite 保存任务标识、设备归属和 Token 数，升级可沿用原有数据库和同步访问密钥。

## 两台电脑上的用法

1. 两台电脑都用同一个 ChatGPT 账号登录本机 Codex。桌面采集读取本机 `CODEX_HOME/auth.json`，沿用应用识别的 Codex 目录。如果 Codex 当前使用系统凭据库，采集器需要本机文件式登录存储。
2. 打开 **Cloud Token** 页，连接同步服务器，点 **在本机采集**。切换页面仍会继续采集。退出桌面应用后，再次打开时需输入同步访问密钥并开启采集。
3. 在发起 Cloud 任务的电脑填写设备名，并在任务运行时登记新版 Cloud 链接或线程 UUID。两台电脑都能看到共享报表。同一任务始终计入首次登记的发起设备，采集器所在的设备可以不同。

## 采集范围

采集器只尝试连接最近活动、有进行中轮次、没有未完成目标且队列为空的登记任务。连接时会用 `thread/resume`，如果任务恰好结束且此间产生了排队消息，Cloud 可能发出排队消息。同步服务器每轮只接受一台电脑发起采集，结果未知的连接会等到下一轮再尝试。

两台电脑都关机以后，实时事件会漏采。如果后来又收到同一线程同一计数周期的累计值，之前的消耗可能包含在该值里。任务在离线期间跑完、或累计计数已经重置时，历史 Token 可能无法恢复。页面显示已观测的计数，并标明缺数据或采集不完整的任务。
