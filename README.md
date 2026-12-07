# Gallery Relay 展陈安全分发

Gallery Relay 向公共展馆的在线终端分发获批的展陈素材。策展人员为一份展包的确切内容签名，审核人员批准该固定版本，发布人员分别向各分馆发布。终端按其所属场馆领用当前展包，分段获取素材，核验完整字节后使用设备密钥确认安装。监管人员可撤回展包或停用展陈签发密钥。服务随即关闭受影响的下载、阻断该版本的播放，并在同一分馆的发布历史中选择仍可信的版本供终端领用。

## 运行与配置

使用 Node.js 22.23.4 和 npm 10.9.9。服务依赖内置的 SQLite、HTTP 和 Ed25519。通过 `npm test` 运行测试，通过 `npm run build` 检查语法，通过 `npm run acceptance` 验证 HTTP 交付、撤回及重启恢复。验证使用本机回环地址与合成素材。

启动前为 `GALLERY_ADMIN_TOKEN` 设置本地随机生成的凭据，至少 32 个 base64url 字符。重新打开该数据库时须提供同一凭据。执行 `npm start` 启动。可以通过 `GALLERY_DB` 和 `GALLERY_PORT` 设置 SQLite 路径和端口，默认值为 `gallery.sqlite` 和 8080。服务在 127.0.0.1 监听。若终端在另一台主机上，使用 HTTPS 反向代理接入，并保留方法、Range、If-Match 和服务的缓存控制响应头。SQLite 数据库、WAL 文件及凭据目录应只有对应的服务账号可访问。备份时使用与 SQLite 一致的备份方式。

`GALLERY_LEASE_MS` 用于设置租约有效期，范围是 1,000 至 900,000 毫秒，默认 120,000 毫秒。接口时刻采用 Unix 毫秒。终端与服务的时钟误差应小于预期传输窗口。服务使用自身时钟裁定有效期，终端在开始安装时也会检查本地时钟。

## 馆方角色和操作

调用时通过 `Authorization: Bearer` 传递相应操作者的凭据。JSON 请求使用 `Content-Type: application/json`。登记响应仅在签发凭据时返回令牌，领用方应妥善保存。Ed25519 私钥保留在签名者所在的制作环境或设备中。终端通过可信的配置过程固定允许使用的策展公钥。

| 角色 | 方法与路径 | 输入或用途 |
| --- | --- | --- |
| 管理员 | `POST /v1/operators` | `name` 和 `role`。支持 curator、reviewer、publisher、guardian、auditor |
| 管理员 | `POST /v1/exhibits` | `exhibit` 和 `label` |
| 管理员 | `POST /v1/channels` | `venue` 和 `exhibit` |
| 管理员 | `POST /v1/keys` | `curator`、`keyId` 和 `publicKey`。公钥使用 base64url 编码的 Ed25519 SPKI DER |
| 管理员 | `POST /v1/terminals` | `terminal`、`venue`、`keyId`、`publicKey`、`formats`、字节容量 `capacity` |
| 管理员 | `POST /v1/principals/{name}/suspend` | `reason`。永久停用该凭据 |
| 策展员 | `PUT /v1/artifacts/{digest}` | 原始字节，类型为 application/octet-stream。摘要采用小写十六进制 SHA-256 |
| 策展员 | `POST /v1/manifests` | 带 `body` 与 `signature` 的签名信封 |
| 策展员 | `POST /v1/excerpts` | 带 `body` 与 `signature` 的节选信封 |
| 审核员 | `POST /v1/manifests/{digest}/review` | `result` 取 approved 或 rejected，附 `reason` |
| 审核员 | `POST /v1/excerpts/{digest}/review` | 同上，逐项审定节选 |
| 发布员 | `POST /v1/channels/{venue}/{exhibit}/publish` | `manifest` 摘要与当前通道的 `expectedEpoch` |
| 发布员 | `POST /v1/channels/{venue}/{exhibit}/excerpts` | `excerpt` 摘要，可附 `expectedEpoch` |
| 发布员 | `PATCH /v1/channels/{venue}/{exhibit}/excerpts/{digest}` | `first`、`last`，可附 `expectedFirst`、`expectedLast`。只能在审批范围内收窄 |
| 发布员 | `DELETE /v1/channels/{venue}/{exhibit}/excerpts/{digest}` | `reason`。停止本分馆的节选 |
| 监管员 | `POST /v1/manifests/{digest}/withdraw` | `reason`。适用于使用该展包的全部分馆 |
| 监管员 | `POST /v1/excerpts/{digest}/withdraw` | `reason`。停止该节选的全部分馆发布 |
| 监管员 | `POST /v1/keys/{keyId}/distrust` | `reason`。停用该密钥签发的全部展包 |
| 馆方人员 | `GET /v1/manifests/{digest}`、`GET /v1/channels/{venue}/{exhibit}` | 查询版本清单、审批记录及通道世代 |
| 馆方人员 | `GET /v1/excerpts/{digest}`、`GET /v1/channels/{venue}/{exhibit}/excerpts` | 查询节选审定记录及分馆发布边界 |
| 管理员、监管员、审计员 | `GET /v1/terminals/{terminal}/screens/{exhibit}` | 查看安装记录、可领版本和放映决定 |
| 管理员、审计员 | `GET /v1/audit/entries`、`GET /v1/audit/integrity` | 分页查看操作记录，检查审计链 |

清单正文包含 `schema: 1`、展品 `exhibit`、正整数 `serial`、`keyId` 及 1 至 24 个 `items`。每个素材条目包含唯一的逻辑槽位 `slot`、摘要 `digest`、长度 `size` 和格式 `format`。每个摘要对应不可修改的素材，大小上限为 2 MiB。支持 audio/ogg、image/png、text/plain 和 video/mp4 四种格式声明。声明用于核对终端兼容性，媒体是否适合播放由馆方审核。多个槽位引用同一摘要时，计算展包容量只计一次。

使用 `lib/trust/signatures.js` 的 `signDocument(privateKey, 'exhibit', body)` 签署清单。原文由 UTF-8 的 `gallery-relay/v1/exhibit`、换行及规范 JSON 拼接而成。对象键递归排序，数组保留顺序。清单摘要由不含签名域前缀的规范 JSON 正文计算。同一展品的序号绑定唯一正文。材料修改或被拒绝后，须另建序号提交审批。

节选正文包含 `schema: 1`、`exhibit`、`keyId`、节选 `excerpt`、所属 `manifest`、`slot`、闭区间 `first` 与 `last`、`content`，可选 `label` 和 `authorization`。摘要 `content` 是小写十六进制 SHA-256，必须与批准展包中该槽位对应字节完全一致，服务据此核对提交者没有越界或拼凑数据。`authorization` 用来随节选一并下发口述授权说明。使用 `signDocument(privateKey, 'excerpt', body)` 签署，签名域为 `excerpt`。同一展包内可登记多个节选，区间允许重叠；同一展包内同名节选只能绑定一个正文。节选须经独立审核，且只可在其批准区间内收窄。一项节选的审核只授权该项节选本身，不构成对同一文件中其他节选或完整展包的放映许可。

节选按分馆发布，发布时服务要求其 `manifest` 与通道当前有效展包一致、终端的格式可用。`PATCH` 只能收窄到审定区间以内，并可携带 `expectedFirst`、`expectedLast` 避免并发覆盖。`DELETE` 记录停止原因后立即生效。监管员的全馆撤回作用于所有分馆的同一节选。通道换版、展包撤回或密钥停用时，旧节选的发布不再有效，终端只能取得当下仍获准的节选。

通道第一次发布使用世代 0 作为期望值，通道变化后世代递增。常规发布的序号必须大于本通道历史上已发布的最高序号。新版发布后，内容仍可信的已安装旧版可继续播放。撤回展包或停用其签发密钥时，服务会关闭其开放租约，并禁止播放已安装的受影响版本。若同一通道存在更早发布且仍可信的展包，服务选择最近的一份并分配新世代。回退后，常规发布仍须超过原序号水位。撤回某个清单时，其他仍获授权的展包可以继续使用相同字节。

## 终端协议

| 方法与路径 | 行为 |
| --- | --- |
| `POST /v1/offers/{exhibit}` | 按终端、分馆、展品、清单及世代签发或复用有效租约，核对格式和容量 |
| `GET /v1/leases/{lease}/items/{slot}` | 依 `Range: bytes=first-last` 获取闭区间，每段不超过 65,536 字节。`If-Match` 须使用带引号的精确摘要。成功响应为 206，携带 ETag 和 Content-Range |
| `DELETE /v1/leases/{lease}` | 释放调用方持有的开放租约 |
| `POST /v1/receipts` | 核验设备签名、租约、世代和完整槽位清单，在同一事务中更新安装状态 |
| `POST /v1/previews/{exhibit}` | 为终端、分馆、展品签发或复用节选预览租约，按终端格式筛选可用节选 |
| `GET /v1/previews/{lease}/excerpts/{excerpt}` | 依 `Range` 获取节选字节。`If-Match` 使用节选的 `content` 摘要。只可请求批准区间，越界返回 416，超出区间末端的请求按 416 拒绝或截断到区间边界 |
| `DELETE /v1/previews/{lease}` | 释放调用方持有的开放预览租约 |
| `POST /v1/previews/receipts` | 核验设备签名并记录节选已准备，只更新节选准备状态，不写入整包安装记录 |
| `GET /v1/screens/{exhibit}` | 查询已安装版本、可领取版本、放映许可及逐项节选状态 |

预览租约与整包租约相互独立：签发预览租约不会领用或安装整个展包，`POST /v1/previews/receipts` 只登记节选已准备，`GET /v1/screens/{exhibit}` 的 `installed` 仍为空，`playback` 不会因此变为可放映。已开始的预览租约在同一个版次内继续有效；发布可独立播放的新节选时，后续申请复用原租约并增补该项，终端只需下载新增字节，不必从头重取整个大文件。若公开边界被收窄，终端已核验的本地区间可直接复用；扩大边界或换版一律不被接受。已准备但边界已更新的节选会在终端显示为待重新核验，不能作为放映依据。

预览回执采用 `body` 和 `signature`，签名域为 `preview`。正文包含 `schema: 1`、`terminal`、`keyId`、`lease`、`manifest`、`epoch` 及 `items`；每项记录节选摘要 `excerpt` 与 `content`。服务核对设备密钥、租约、版次和所报内容哈希，并为每项节选保留独立的准备记录。整包回执仍使用 `receipt` 域，其正文只描述完整槽位清单，二者不会被混用。

整包安装回执采用 `body` 和 `signature`，签名域为 `receipt`。正文包含 `schema: 1`、`terminal`、`keyId`、`lease`、`manifest`、`epoch` 与 `items`。每个条目记录 `slot` 和 `digest`。回执是终端的签名声明，服务将其与已登记的设备密钥和租约对照。随项目提供的终端程序在本地核验展包并完成落盘后才签名。重传同一已确认正文时，服务返回原回执和最新放映状态。新的回执需要使用仍有效的租约。终端再次查状态即可获知放映授权的变化。

在终端用进程管理器传入 `GALLERY_TERMINAL_TOKEN` 后，可通过 `node terminal.js path/to/config.json install garden` 安装展品，或用 `preview` 动作准备节选、用 `excerpts` 动作列出当前可独立预览的节选。配置由 `address`、`terminal`、`keyId`、`privateKeyPath`、`root` 和 `trustedKeys` 组成。私钥采用 PEM 文件，文件相对路径从配置文件所在目录解析。`trustedKeys` 保存策展密钥标识与公钥的映射。缓存应放在终端账号独占的本地目录。终端先下载到临时目录，验证通过后重命名目录使其生效。已经验证过的缓存可以直接重用，缓存校验不通过时需移走或隔离该清单的目录后再试。

`preview` 会为获批节选下载字节、核验内容并报送准备回执，节选缓存按展包摘要与节选摘要分目录存放；`excerpts` 输出的每一项给出 `playable` 路径或不可播放原因，明确区分 `prepared`、`unverified`、`stale`、`stopped` 与 `unavailable`。这些路径只覆盖节选区间，可配音授权说明，但不会让整个作品被视为已安装。

使用同一配置和 `playback` 动作获取可放映目录。播放器在开播前和播出期间查询状态，授权终止或无法读取状态时停播。目录内的 `manifest.json` 给出逻辑槽位，媒体文件以摘要命名。解码和展示由播放器完成。

## 审计与故障处理

服务分别保存审批、通道、租约和回执数据，并为有实质影响的操作生成带序号的串联审计记录。审计分页使用 `after` 和 `limit`，单页最多 100 条。服务启动时验证已有记录链。定期将末尾摘要和序号保存到独立受保护的介质，可作为后续核对的信任据点。数据库仍须按馆方规则备份及保护。

收到 409 时先检查业务状态，例如发布世代过时、缺少审批或设备容量不足。发布应从最新的通道状态重试。传输返回 410 表示原授权结束，应申请新租约并核对新旧展包。返回 412 表示请求钉住的摘要与获配槽位不符。返回 503 时根据响应的 `error` 字段区分暂时忙碌和素材完整性问题。预览请求返回 410 `EXCERPT_UNAVAILABLE` 时，响应头 `X-Excerpt-State` 指明节选是已停止、换版还是随整包撤回；`GET /v1/screens/{exhibit}` 的 `previews.excerpts` 则为每项给出当前状态与原因。
