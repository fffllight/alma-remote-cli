# 使用指南（全平台）

`alma-remote` 让你在一台没有桌面的机器上，用命令行控制另一台电脑上的 Alma Desktop：探活、派任务、读回复，走的是 Alma 官方 Remote Access 的加密中继，和手机 App 连的是同一条隧道。

先分清两个角色，后面所有步骤都是围着它们转的：

| 角色 | 是什么 | 平台 |
| --- | --- | --- |
| **宿主** | 装着 Alma Desktop、真正干活的那台电脑 | Windows 或 macOS，步骤一样 |
| **控制端** | 跑 `alma-remote` 发号施令的这边 | Linux / macOS 已实测；Windows 理论可行（见第 2 节的说明） |

典型场景：控制端是一台常开的服务器或虚拟机，手里攥着两条配对链接，一条连 Windows 台式机、一条连 Mac，想派活给谁就切到谁（第 4 节）。

只想确认能连上：做完第 1–5 节，`probe` 返回 `"ok":true` 就行，不会动宿主上的任何东西。想派活，再看第 6 节。

## 1. 宿主侧：开远程访问，生成链接（Win / Mac 一样）

在宿主的 **Alma Desktop › Settings › Remote Access** 里开启远程访问，生成配对链接。

- **一台宿主一条链接。** 有几台宿主就生成几条，各存各的文件，不要混用。
- 宿主必须开着机、没睡、Alma 在运行。中继叫不醒睡着或关机的机器，连接失败先回宿主看一眼。
- 链接怎么传到控制端：用你信任的、不会留副本的方式（当面、加密通道手动转交）。别走聊天、工单、日志、云同步笔记这类会留痕的渠道。为什么这么讲究，看第 4 节开头的红线。

## 2. 控制端：装环境

要三样东西：git 拉代码、Bun 跑工具、用连接器时还要 python3（只用标准库，不用装任何包）：

```sh
git --version
python3 --version
```

Bun 的装法（仓库本身没写怎么装，以下是通用装法，二选一）：

```sh
# Linux / macOS，方式 A：官方脚本
curl -fsSL https://bun.sh/install | bash

# macOS，方式 B：Homebrew
brew install oven-sh/bun/bun
```

装完确认 `bun --version` 有输出。入口脚本先在 PATH 里找 `bun`，找不到再看 `~/.bun/bin/bun`，都没有就直接报错退出——Node 替代不了。

**Windows 当控制端**：Bun 有 Windows 版（PowerShell 里 `irm bun.sh/install.ps1 | iex`），代码本身跨平台；但配对文件的权限校验是 POSIX 语义（要求恰好 0600），Windows 上的文件权限模型对不上，**这一组合没有实测过**。真要在 Windows 上当控制端，建议放进 WSL 里跑，和 Linux 完全一致。

## 3. 拿到代码

```sh
git clone https://github.com/fffllight/alma-remote-cli.git
cd alma-remote-cli
bun install
./alma-remote --help
```

下文都从仓库根目录执行。不用编译、不用在控制端起任何服务，入口脚本直接用 Bun 跑源码。

## 4. 配对链接：当全权凭证对待

先把这句话看完：**配对链接就是那台宿主上 Alma 的全权凭证**。谁拿到它，谁就能以宿主用户的身份调用 Alma 的 API，包括 shell 工具。所以：

- 只存进配对文件，别粘到命令行参数、环境变量、脚本或任务正文里；
- 一台宿主一个文件，文件名自己区分（如 `pairing-link-win`、`pairing-link-mac`），其中默认那台放标准位置。

默认文件是 `~/.config/alma-remote/pairing-link`。在控制端写入（输入时不回显，不会进 shell 历史）：

```sh
mkdir -p ~/.config/alma-remote
chmod 700 ~/.config/alma-remote
python3 - <<'EOF'
import getpass, os
from pathlib import Path
p = Path.home() / ".config" / "alma-remote" / "pairing-link"
link = getpass.getpass("粘贴完整配对链接（不回显）: ").strip()
fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.write(fd, link.encode())
os.close(fd)
os.chmod(p, 0o600)
print("已写入")
EOF
```

第二台宿主的链接同理，写到另一个文件（把脚本里的文件名换掉即可）。验权限就行，**不要 `cat` 出来看**：

```sh
ls -l ~/.config/alma-remote/
```

目录应是 `drwx------`（0700）、文件应是 `-rw-------`（0600）。权限不对 CLI 会直接拒绝，而且它不会自动帮你改——自己 `chmod` 修好。它还会检查从根到直接父目录的整条路径：每一级都得是普通目录、不能有中间符号链接、属主是本人或 root、不能被人人或外部组改写（带 sticky 的 /tmp 这类除外）；配对文件本身必须恰好 0600，带 setuid/setgid/sticky 等特殊位也会被拒绝。如果某个文件曾经被别人读到过，别只改权限，直接回宿主重新生成一条新链接换上。

**切换宿主**靠换配对文件，两种方式：

```sh
# 方式一：单次指定
./alma-remote --link-file ~/.config/alma-remote/pairing-link-mac probe

# 方式二：当前终端默认都走这台
export ALMA_PAIRING_LINK_FILE=~/.config/alma-remote/pairing-link-mac
```

注意连接器（第 6 节的 `client.py`）是个例外：它为了防串话，永远只认默认文件、忽略这两个环境变量。也就是说连接器是单宿主的——想用连接器控另一台宿主，就把默认文件换成那台的链接；多宿主频繁切换请直接用 CLI 的 `--link-file`。

## 5. 首次验证

```sh
./alma-remote probe
```

它建隧道、问一下宿主的健康接口。成功时输出一行 JSON，大意是：

```json
{"ok":true,"status":200,"via":"relay","ms":1200,"host":{"name":"Alma","version":"…"}}
```

看到 `"ok":true` 就说明通了。宿主健康接口明确返回不健康（`ok:false` 或 `status` 不是 `ok`）时，即使带了正常的 `app`/`name` 字段也不算健康。`ms` 是含建连的总耗时；失败时看输出里的 `category`，到第 9 节对号入座。多宿主时每条链接都这样验一遍（带上 `--link-file`）。连接器版的 `probe` 会对宿主返回的字段做同样的链接形态擦除。

## 6. 日常用法

### 6.1 直接调宿主 API：`fetch`

```sh
./alma-remote fetch GET /api/health
./alma-remote fetch GET '/api/threads?fields=list'
```

语法是 `fetch 方法 路径 [正文]`，路径写相对路径就行，别写完整 URL。正文不想出现在命令行里时用 `--body-stdin` 从标准输入读。注意：`fetch` 只管把请求送到，返回有效的 2xx/3xx 都算退出 0——**「请求成功」不等于「任务被接受」**，派活请用下面的连接器，它把结果确认做严了。宿主返回非法 HTTP 状态（0、负数、1xx）按 `INVALID_RESPONSE` 错误处理；响应头已到但读正文出错或超时，错误状态行仍保留已知的 `status` 和原始 `category`。

### 6.2 用连接器派活：六个命令

一条铁规矩先说：**每个新任务开一个新 thread**。只有续同一件事才显式带 `--thread-id` 回到旧 thread；不要把不相干的任务塞进旧 thread，也不要对同一个任务先异步派一遍、再同步派一遍——那是派了两次。

| 命令 | 干什么 |
| --- | --- |
| `probe` | 探活，和 `./alma-remote probe` 一样，确认连接器这条路也通 |
| `list_threads` | 列最近的 thread（`--limit N` 限条数），忘了 id 时靠它按标题和时间找回来 |
| `ask_agent` | 派任务、立刻返回，不等结果。适合长任务，记下返回的 `thread_id` |
| `thread_status` | 查某个 thread 跑到哪了：`running` / `done` / `error` / `stopped` |
| `thread_result` | 取某个 thread 里最新一条回复的全文（纯文本，不是 JSON） |
| `ask_agent_sync` | 派任务并等它跑完，一次拿回回复。适合短任务 |

短任务一把梭：

```sh
python3 connector/bin/client.py ask_agent_sync --task '用一句话说明当前工作区的用途，不修改文件。' --timeout 600
```

`--timeout` 单位是秒（默认 300），而且是**全程共用一个预算**：建 thread、发送、轮询、取回复以及最终回复的清理与序列化都在这段时间里，不是每步各给一份。同一用户消息后有多条 assistant 回复时只认最后一条完整回复；同文并发任务无法区分归属、或基线消息数与基线回复 ID 都拿不到时，会按未确认失败处理，不会猜。

长任务分两步：

```sh
python3 connector/bin/client.py ask_agent --task '把工作区顶层目录列出来并简述用途，不修改任何文件。'
# 记下返回的 thread_id，之后：
python3 connector/bin/client.py thread_status --thread-id <id>
python3 connector/bin/client.py thread_result --thread-id <id>
```

两个派活命令都支持 `--task-file <文件>` 从文件读任务正文，也支持 `--title`、`--model`、`--effort`、`--workspace-id`；不指定模型就用宿主自己的配置。注意派活是真的会调用宿主上的 Alma 干活、可能消耗它的模型额度，不是演习。

### 6.3 写入结果有三态，别重发

`ask_agent` / `ask_agent_sync` 的返回里都有 `write_result`，先看它再决定下一步：

| `write_result` | 含义 | 下一步 |
| --- | --- | --- |
| `confirmed` | 宿主明确确认收到了（2xx 且回了 `{"ok":true}`） | 记下 id，查状态、等结果 |
| `rejected` | 宿主明确拒绝（4xx，比如 thread 正忙回 409） | 这一步没写进去；先查状态，再由你决定要不要重新派 |
| `unknown` | 没拿到可靠确认（5xx、断连、超时……） | **可能已经写进去了**。先用 `thread_status` / `list_threads` 查清楚，不要盲目重发 |

连接器自己永远不会自动重发任何写操作。你也别给它套重试循环——要重复查，只重复只读命令。

## 7. 可选配置

只影响当前终端，关掉就没了：

- **`ALMA_PC_WORKSPACE_ID`**：把新 thread 的默认工作区固定成宿主上某个已有工作区（填工作区 id，不是路径）。单次覆盖用 `--workspace-id <id>`，临时不用默认用 `--workspace-id none`。
- **`ALMA_REMOTE_BIN`**：指定连接器调用哪个 `alma-remote` 可执行文件。不设时它先找仓库根目录那个，再找 `~/alma-remote-cli/alma-remote`。

```sh
export ALMA_REMOTE_BIN="$PWD/alma-remote"
```

## 8. 代理

Bun / Node 自带的 WebSocket 不读代理环境变量，这个 CLI 自己读了并显式传给 WebSocket 实现，顺序是 `https_proxy` → `HTTPS_PROXY` → `http_proxy` → `HTTP_PROXY` → `all_proxy` → `ALL_PROXY`，取第一个非空的。

所以控制端必须走代理才能出网时，确保**运行命令的那个终端**里已经导出了代理变量，再跑 `probe` 验证。改了大写变量没生效，先查是不是有个小写变量抢了先。

## 9. 故障排查

**`CONNECT_FAILED`——隧道没建起来。** 没收到宿主任何回应，原因未定，**不能据此断定宿主离线**。按顺序查：宿主开机且醒着吗？Alma Desktop 在跑、Remote Access 开着吗？控制端这边的网络和代理对吗？都排除后重新 `probe`，别拿重发任务来试连接。

**`AUTH_FAILED`——配对失效。** 当前链接和宿主对不上了（比如宿主重新生成过链接）。回宿主的 Settings › Remote Access 重新生成一条，替换对应文件，再 `probe`。别去手改旧链接。多宿主时先确认没拿错文件——这是最常见的原因。

**`ask_agent_sync` 退出 124——等超时了，不是任务失败。** 输出里有 `thread_id` 和卡住的阶段（`stage`）。任务很可能还在宿主上跑，或者已经跑完只是没等到。用那个 id 去 `thread_status` 查、`thread_result` 取——**不要重新派一遍**。如果连 id 都没有，先 `list_threads` 按标题和时间找。

**配对文件报错（`PAIRING_NOT_FOUND` / `PAIRING_FILE_UNSAFE` / `INVALID_PAIRING`）**——文件不存在、权限或类型不对、或内容不是完整链接。按第 4 节只查元数据（路径、权限），不要打印内容。

## 10. 安全红线

就三条：

1. 配对链接只存配对文件（目录 0700、文件 0600），不进 git、不进聊天和日志、不当参数传、不写进任务正文。
2. 每台宿主用自己生成的链接，一台一个文件，别把一条链接抄来抄去共用。
3. 只要怀疑泄露，别犹豫：回宿主重新生成链接让旧的作废，换掉控制端对应的文件，再 `probe` 验证。不要指望任何「输出擦除」兜底。
