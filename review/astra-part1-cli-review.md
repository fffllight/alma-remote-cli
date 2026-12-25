# 上一轮 Astra 审查的第一部分结论（CLI 部分，供复核参考）

来源：第一轮 Astra 审查只跑完了第一部分（alma-remote-cli 的 CLI），连接器 client.py 部分未完成。以下为原文要点，供后续复核时对照验证，不要直接当结论。

审查结论：不建议按当前版本发布。存在凭证泄露路径、配对文件处理不安全以及实际连接目标与调用方预期不一致的问题。上游 E2E 客户端的会话建立顺序未发现误用，但 CLI 对其返回数据和异常信息的信任范围过大。（静态审查，未实际运行测试。）

## 阻断问题

- B1. 文件系统异常可能直接打印完整配对链接：src/cli.ts 的 loadPairing()、main().catch()——statSync/chmodSync/readFileSync 的原生异常含原始路径，顶层直接打印 error.message；若用户误把原始链接传给 --link-file 或 ALMA_PAIRING_LINK_FILE，完整凭证可能进 stderr 和日志。
- B2. 隧道异常未经脱敏直接输出：cli.ts 的 catch 与上游 session.ts onHandshake()、client.ts onInnerFrame()——握手错误可携带对端 message、宿主 herr 可携带任意文本，CLI 原样写入 JSON/stderr；WebSocket 构造异常还可能包含连接 URL、路由令牌或代理凭证。无输出脱敏或安全错误白名单。
- B3. 正常响应输出同样没有凭证保护：probe 输出响应体前 200 字符、fetch 输出完整响应体；若宿主 API 返回含配对链接或 code 的配置/诊断内容，凭证直接进 stdout。README 的「原样输出任意响应体」与「绝不输出凭证」存在冲突。
- B4. 配对文件自动 chmod 存在符号链接及 TOCTOU 问题：loadPairing() 中 statSync/chmodSync/readFileSync 均按路径独立操作并跟随符号链接，未验证文件类型和所有者；应拒绝符号链接和非普通文件，用同一文件描述符完成检查与读取。
- B5. 配对凭证来源优先级错误：帮助声明 ALMA_PAIRING_LINK 优先于默认配对文件，但实际只要默认文件存在就忽略环境变量——调用方指定新凭证后，带副作用的请求仍可能发到旧宿主。

## 一般问题（G1–G15，要点）

- G1 权限检查只查 (mode & 0o077)===0，并未真正强制恰好 0600；自动收紧消除不了此前已被读取的泄露风险。
- G2 --link-file / --direct 缺值时不报错，可能静默回退到其他连接方式（如 probe --direct 把 directUrl 设为 undefined 后走 relay）。
- G3 未知选项与多余位置参数被静默忽略，拼错选项不报错。
- G4 代理环境变量支持不完整：未处理 HTTP_PROXY/http_proxy 与 NO_PROXY/no_proxy；回环 relay 仍可能被显式传入代理。
- G5 --direct 未验证目标（协议/主机/路径/用户信息），且任何非空 directUrl 都跳过显式代理，与 README 描述的 LAN 直连范围不完全一致。
- G6 代理配置靠多重类型断言绕过类型检查，运行时接口变化时 tsc 通过也不能证明代理有效。
- G7 WebSocket 打开失败不能据此判定宿主离线：CLI 没拿到实际 HTTP 502 状态及响应体，README 把 Failed to open relay tunnel 确定解释为同一个 502，证据不足、可能误导定位。
- G8 错误分类不稳定：认证失败、配对失效、网络故障、参数错误统一退出码 2，调用方只能解析不稳定的错误字符串。
- G9 probe 成功判定（res.ok，200–299）与 fetch（status<400）及 README 声明不一致，302 时一个退 1 一个退 0。
- G10 probe 在参数解析/配对读取阶段失败时只输出 stderr、不输出一行 JSON，与 README 承诺不符。
- G11 --timeout 与连接超时不一致：连接及握手被硬限最多 20 秒，README 未说明两套限制。
- G12 fetch 并非原样输出：响应体末尾无换行时主动追加 0x0a，改变二进制/精确文本/校验值。
- G13 GET/HEAD 的请求体被上游静默丢弃，CLI 却照常接受 BODY 参数并加 content-type，可能误导调用方。
- G14 整个响应体无上限读入内存（await res.arrayBuffer()），大响应可能耗尽内存、持续响应直到超时都无输出。
- G15 配对解析器允许带路径的 relay URL 并返回完整 href 而非 origin，与「仅 relay 源」描述不完全一致，异常路径会被带进实际 WebSocket 地址。

## 建议（S1–S6，要点）

- S1 集中式安全错误映射：固定错误类别（PAIRING_FILE_ERROR / INVALID_PAIRING / AUTH_FAILED / PAIRING_REPLACED / CONNECT_FAILED / TIMEOUT），不确认宿主离线时只报 CONNECT_FAILED。
- S2 优先拒绝权限不安全的配对文件而非静默修复；保留修复则用文件描述符操作，并提示评估是否轮换凭证。
- S3 补凭证防泄露回归测试：用虚假测试凭证覆盖文件不存在、权限错误、无效链接、凭证来源错误、握手拒绝、超时、对端错误文本、响应体含凭证等情况，断言 stdout/stderr 均不含测试链接或 code。
- S4 用与 Bun 版本匹配的类型定义去掉双重断言，补代理集成测试（经代理完成 WS 101 升级及后续 E2E 请求）。
- S5 区分显式帮助与参数错误：--help 输出 stdout 退出 0，参数错误才 stderr 退出 2。
- S6 README 补原始环境变量凭证的安全说明：ALMA_PAIRING_LINK 可能被子进程继承/诊断采集/shell 历史记录，首选受保护的配对文件。

## 上游调用抽查结论

cli.ts 通过 RelayE2EClient.fetch() 自动建连并等握手完成、finally 调 close()，顺序正确；正常配对解析失败用固定错误模板、未插入原始链接；relay 路径用派生路由令牌而非原始 code。未发现 CLI 把配对 code 拼入请求头/请求体/relay 地址/子进程参数，也未发现上游重放帧调试日志直接打印凭证。

合并建议原文：优先修复 B1–B5，再统一错误分类、代理行为和 README 契约；修复原则上都可在自研 cli.ts 层完成，无需改上游协议文件。
