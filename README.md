# alma-remote — 无头 Alma Remote 客户端

一个没有 GUI 的命令行客户端：走 Alma 官方 Remote Access 的同一套端到端加密中继隧道，连到另一台电脑上运行的 Alma Desktop，调用它的本机 HTTP API。

桌面版的「Add computer…」只能在 App 里点。这个工具把同样的事做成 CLI，于是没有桌面的机器（服务器、虚拟机、另一台电脑的终端）也能当控制端：探活、发请求、派任务、读回复，全在命令行里完成。

协议代码复用上游开源实现（[yetone/alma](https://github.com/yetone/alma)，MIT）：`src/lib/relayE2E/` 四个文件与 `src/lib/remoteHandoff.ts` 从上游仓库 `shared/lib/` 复制而来，见 `LICENSE.upstream`（仅对宿主返回的非法 HTTP 状态——0、负数、1xx——做了严格拒绝，不再默认成 200）。本仓库自研的是 CLI 外壳（`src/cli.ts`）和一个 Python 连接器（`connector/`）。

## 快速开始

需要 [Bun](https://bun.sh)（运行时直接跑 TypeScript，Node 替代不了）：

```sh
git clone https://github.com/fffllight/alma-remote-cli.git
cd alma-remote-cli
bun install
```

在宿主的 **Alma Desktop › Settings › Remote Access** 里生成配对链接，存到控制端的默认配对文件（权限必须恰好 `0600`）：

```sh
mkdir -p ~/.config/alma-remote
chmod 700 ~/.config/alma-remote
# 用不会留痕的方式把链接写进 ~/.config/alma-remote/pairing-link，具体见使用指南第 4 节
./alma-remote probe
```

`probe` 输出一行 JSON，看到 `"ok":true` 就是通了。宿主健康接口明确返回不健康（`ok:false` 或 `status` 不是 `ok`）时，即使带了正常的 `app`/`name` 字段也不算健康。

**配对链接 = 宿主的完整控制凭证**，拿到它的人能以宿主用户身份调用 Alma API（包括 shell 工具）。只存这个 0600 文件，不贴聊天、不进日志、不当命令行参数。细节见使用指南的安全红线。

## 文档

- **[全平台使用指南](docs/usage-guide.md)**：从装环境、配对、验证到派任务、排障的完整流程，含一台控制端连多台宿主（Windows / Mac）的配法。
- **[连接器说明](connector/CONNECTOR.md)**：Python 连接器六个命令的完整契约——写入三态、超时语义、错误恢复。

## 用法速览

```sh
./alma-remote probe                                    # 建隧道 + 探活，输出一行 JSON
./alma-remote fetch GET /api/health                    # 直接调宿主 API：响应体走 stdout，状态走 stderr
./alma-remote fetch POST /api/threads --body-stdin     # 正文从 stdin 读，不进命令行参数
./alma-remote --link-file ~/.config/alma-remote/pairing-link-mac probe   # 换一个配对文件 = 换一台宿主
./alma-remote --direct ws://192.168.1.10:23001/__alma_e2e__ probe        # 局域网直连，跳过中继
```

派任务用连接器，比裸 `fetch` 多一层结果确认（写操作三态、绝不自动重发）：

```sh
python3 connector/bin/client.py ask_agent_sync --task '列出当前工作区的顶层目录，不修改文件。' --timeout 600
python3 connector/bin/client.py ask_agent --task '…'   # 长任务：先派出去，记下 thread_id
python3 connector/bin/client.py thread_status --thread-id <id>
python3 connector/bin/client.py thread_result --thread-id <id>
```

退出码：`0` 宿主返回有效 HTTP 状态 < 400；`1` 宿主返回 ≥ 400；`2` 本地错误（参数、配对文件问题）；`3` 隧道错误（连接、握手、超时，以及宿主返回 0/负数/1xx 等非法 HTTP 状态时的 `INVALID_RESPONSE`）。失败时带机器可读的错误类别（如 `CONNECT_FAILED`、`AUTH_FAILED`），完整清单在 `--help` 和使用指南里。

## 协议要点

配对链接格式（桌面端与本 CLI 共用同一解析器）：

```
alma://connect?u=<relayOrigin>&k=<code>&e2e=1
```

- `k` 是 43 字符的 256-bit 随机 code，也是唯一的密钥材料：会话密钥由临时 ECDH 密钥对经 HKDF 派生、code 作 salt 并生成双方确认标签，中继做中间人也算不出会话密钥；中继只见由 code 派生的路由令牌及其哈希，见不到 code 本身。
- `u` 是中继地址，必须 https（http 仅限回环），官方默认 `https://relay.alma.now`。
- 链接里没有局域网地址：直连地址是客户端事后探测宿主的局域网监听得到的，本 CLI 用 `--direct` 显式指定。
- 隧道内就是普通 HTTP，经一条 WSS 多路复用传输；探活用的就是 `GET /api/health`。

配对文件来源优先级：`--link-file` → `$ALMA_PAIRING_LINK_FILE` → `$ALMA_PAIRING_LINK`（原始链接）→ 默认文件。显式给出的来源出错就报错，**不回退**到下一个——空值通常是上游配置漏填，静默回退只会掩盖它。加载时拒绝符号链接、非普通文件、非本人所有、超过 8 KiB、权限不是恰好 0600 的文件（含 setuid/setgid/sticky 等特殊位）；所在路径从根到直接父目录的每一级都必须可信：普通目录、无任何中间符号链接、属主是本人或 root、不能被人人/外部组改写（/tmp 这类带 sticky 的除外）。CLI 不会自动改权限。连接器则更严：它剥掉子进程的配对环境变量，永远只用默认文件。

环境变量里的代理会被显式传给 WebSocket 实现（Bun / Node 的 WS 默认不读代理变量，这是「无头设备连不上中继」最常见的卡点之一）；回环中继、命中 `NO_PROXY` 的主机和 `--direct` 直连不走代理。

## 安全模型（如实版）

- CLI 对输出做凭证擦除：已知的真实链接与 code 的确切字符串，出现在响应体、摘要、错误信息里会被抹除或整段拒绝输出。但这不是通用 DLP——编码变体、其他标识符、二进制内容不在覆盖内，别拿擦除当防泄露的底。
- 发送方向同理：请求行、正文、请求头的名称和值里检出当前凭证就拒绝发出；参数错误信息不回显请求头名称。
- 错误信息只用固定类别和受控文本，不拼接原始异常（异常文本可能带路径或对端任意内容）。
- 中继只转发密文，但能拒绝或掐断连接；宿主离线时中继回 502，那不是本地故障。反过来 `CONNECT_FAILED` 只说明隧道没打开，不等于宿主离线。

## 已知取舍

- `--direct` 接受任何 `ws://` / `wss://` 地址，不限局域网——调用方对自己给的地址负责，别把这个值交给不可信来源拼装。
- 连接与握手有 20 秒硬上限，`--timeout`（默认 30 秒）只管单次请求总时长。
- `NO_PROXY` 的 CIDR 网段与 IPv6 字面量条目未实现（按字面字符串比较，不会命中）。
- 上游 `relayE2E` 未导出 WebSocket 相关类型，`src/cli.ts` 用本地镜像类型加两处收窄断言适配，断言点在代码注释里标明。

## 测试

- 上游单元测试（原样复制，vitest）：31/31
- CLI 凭证安全回归 `test/cli-security.sh`（全用一眼假的测试 code，断言凭证不出现在任何输出里）：102/102
- 连接器状态机测试 `connector/test/test_client.py`（写操作最多调用一次、三态对齐、超时退 124、回复按服务端消息 id 绑定、严格 2xx 与截止时间/归属边界）：45/45
- 端到端：本机回环直连、上游中继本体的三方回环、真中继 + 真实宿主（Alma Desktop）探活与线程 API 均实测通过
- 未做：经真实代理完成 WebSocket 101 升级的独立自动化用例（该路径由三方回环在协议层等价验过、真机也经代理成功调用过，但没隔离成可重复用例）

## 许可

本仓库代码为 MIT。上游复制文件的版权与许可见 `LICENSE.upstream`。
