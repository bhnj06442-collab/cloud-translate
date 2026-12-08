'use strict';

/* ============================================================
   云端翻译 · 渲染进程
   ============================================================ */

const api = window.hello || {};
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const STORE_KEY = 'cloudtranslate.settings.v1';
const UPDATE_STORE_KEY = 'cloudtranslate.update.version';
const RELEASE_NOTICE_KEY = 'cloudtranslate.release-notice.version';
const UPDATE_BASELINE_VERSION = '1.0.0';
const DEFAULT_EMBEDDED_TRANSLATION = { v: 2, separate: false, enterTranslate: true, confirm: true, blockChinese: true, noPunctuation: false, stripPeriod: false, sendTarget: 'en-US', boxStyle: 'compact-back', autoTranslate: true, history: true, ownMessage: true, receiveSource: 'auto', readTarget: 'zh-CN', showActions: true, divider: true, fontFamily: '', fontSize: 15, color: '', bold: false, italic: false };

const RELEASE_NOTES = {
  '1.0.80': { summary: 'Signal 加载完成时翻译器自己退到后台的问题修好了：只有你主动点关闭才会收进托盘，窗口被异常隐藏会自动回来。', items: [
    '根因：官方 Signal 客户端以子窗口方式嵌在主窗口里，加载或重建窗口时 Windows 有时会把关闭消息送到翻译器自己的窗口上。旧逻辑一律当成“用户点了关闭”，于是 Signal 一加载出来窗口就消失到托盘，必须去后台再点一次才能打开。',
    '现在只有真正由你发起的关闭（标题栏 X、托盘菜单、窗口在前台时的 Alt+F4）才会收进托盘；其他来源的关闭直接拦下，窗口保持可见。',
    '新增可见性守护：窗口在 2 秒内被异常隐藏会自动恢复；Signal 刚加载完的那段时间被异常最小化也会自动还原，你自己点最小化仍然照常生效。',
    '原生窗口命令加归属校验：关闭、隐藏、挂载前先确认句柄仍属于该 Signal 进程，绝不会再把“关闭窗口”发给翻译器自己。',
    '新增窗口状态日志（用户数据目录 logs/window-state.log），记录每次隐藏、最小化与恢复的来源，便于以后定位。',
    '新增回归测试 15 项，覆盖关闭来源判定与自动恢复规则。'
  ] },

  '1.0.79': { summary: 'WhatsApp 选中 GIF 后按回车发不出去的问题修好了：回翻失败不再卡住发送，GIF 选项改用真实鼠标点击。', items: [
    '根因一：回翻校对失败或超时会把发送按钮和回车一起锁死，表现就是“卡片在、按回车没反应”。回翻现在只作校对参考，失败或超过 4 秒不再阻止发送，卡片直接提示“回翻失败，可直接发送”。',
    '根因二：部分版本的 WhatsApp GIF 选项只响应 pointerdown/mousedown，页面里合成的 click 完全无效。现在确认发送后先试一次普通点击，半秒内没发出就由主进程在该选项位置发一次真实鼠标点击。',
    '在按下阶段就拦住带中文的 GIF 选择：不等 click，避免个别版本在 mousedown 就把中文随图发出；同一次点击不会再被误当成“二次确认”而重复发送。',
    '发送前校验失败不再静默：会明确提示原因，不会出现“按了没反应”。',
    '新增回归：指针型 GIF 选项、回翻失败仍可发送、同一次点击不重复确认。'
  ] },

  '1.0.78': { summary: '修复 WhatsApp 输入框点不出光标、打不了字；Signal 在翻译通道断开时不再把中文直接发出。', items: [
    'WhatsApp 输入框点不进去的根因是注入的分隔线功能：它会改写应用自身的列宽，并在页面上插入一条全屏高度、可接收鼠标的拖动条。真实页面改版后列识别可能选错容器，把输入框挤窄或盖住。该功能已整体停用，只做清理，不再改动任何页面布局。',
    '取消待确认草稿、GIF 面板关闭等场景不再抢焦点：只有页面本身没有焦点时才补焦点，你正在任何输入框里打字时光标不会被抢走。',
    'GIF 面板关闭检测改为 300 毫秒轻量检查，取消时明确不抢焦点，既能在面板关掉后撤销草稿，也不会打断输入。',
    'Signal：页面重载或 Signal 自己重启后调试绑定会丢失，此前这种情况会让中文原样发出。现在通道断开时直接拦住回车，并提示“翻译通道未连接，请点刷新”，绝不静默发送中文。',
    'Signal：健康检查新增设置下发状态，发现脚本在、绑定在但设置没下发时自动补推，不需要重启 Signal。',
    '新增回归：输入框中心点遮挡检测、分隔线不再注入、点击后仍可输入、通道断开拦截与恢复。'
  ] },

  '1.0.77': { summary: 'Signal 翻译无法使用的问题已从根因修复：进程丢了调试通道会自动带端口重启一次，账号保持登录；安装路径变化也能重新连上。', items: [
    'Signal 自行更新或用户手动双击启动后，进程不再带调试端口，旧逻辑会“接管”这个进程，窗口能看但注入永远失败——这就是翻译整体不可用的根因。',
    '现在接管前先校验进程命令行里的调试端口，并实际探测端口是否在监听；端口缺失、端口不一致或没在监听时，保留账号目录结束该进程，再带调试端口重启一次。',
    '连续多次连不上 Signal 聊天页时也会自动检测并重启恢复，提示“正在重启 Signal 以连接翻译（账号保持登录）”，不需要用户退出账号或重装。',
    'Signal 升级、换安装目录或改用 app.asar.unpacked 后，聊天页路径会变；现在会按 Signal 页面特征回退匹配，仍然只注入 Signal 自己的页面，绝不注入到其它网页。',
    '自愈成功后重置标记，以后 Signal 再次自动更新丢端口仍会自动恢复，不需要等下一个版本。',
    '新增 33 项 Signal 连接自愈专项测试（端口解析、接管判定、端口探测、路径变化回退、多页面不误注入）。'
  ] },

  '1.0.76': { summary: 'WhatsApp 的 GIF / 图片文案现在无法绕过翻译：中文图注一定会先翻译并二次确认，不再随图直接发出。', items: ['在 GIF 面板里直接点选 GIF（WhatsApp 会把输入框里的文案一起发出）时先拦住，翻译并确认后再按同一个 GIF 发出。', '内联图注、预览层图注、普通聊天框里的文案统一走同一道发送闸门；中文文案不因“回车翻译”开关关闭而被直接发出。', '关闭预览、关闭 GIF 面板或改选其他 GIF 时，待确认卡片自动撤销，不扣字符、不重复发送。', '聊天记录里有图片不会被误判成“待发送的 GIF 预览”；英文和纯表情文案照常直接发送。', '顺带加固：图注草稿只在对应输入框仍有原文时生效，避免把译文写进已经切换的输入框。'] },
  '1.0.75': { summary: '修复 Signal 发出后确认框残留，以及 WhatsApp 聊天和 GIF 文案编辑时焦点跑错的问题。', items: ['Signal 只用当前对话新出站气泡的正文核对发送，不把时间、状态或读屏副本当成消息。核对成功自动收起确认框，不能核实时不扣字符、不补发。', '已确认发送的消息在气泡下显示对应中文原稿或本次回翻，不再重复显示外文原文；未确认提示可以关闭，也会自动消失。', 'WhatsApp 普通输入框和 GIF 文案框分别处理。编辑待确认的文案时保留光标，避免后续文字落进另一个框；后台 Signal 不再延时抢回焦点。'] },
  '1.0.74': { summary: 'WhatsApp 的 GIF 文案不再叠写译文；Signal 的气泡翻译与回车发送回到聊天页内。', items: ['WhatsApp：第一次回车或点媒体发送只预览译文，原文保留；确认后才替换文案，防止原文后反复追加译文或表情。', 'Signal：可见聊天消息的译文显示在对应气泡的原文下方，历史消息分批处理；显示和语言使用原有翻译设置。', 'Signal：打开回车翻译和二次确认时，第一次回车预览原文、译文和按设置提供的回翻，第二次回车才发送。Esc 取消，不弹独立窗口。', '发送翻译只有观察到对应的新出站气泡才结算；取消、确认前修改或无法核对发送结果均不扣本次发送字符。'] },
  '1.0.73': { summary: '带表情符号的文案与消息现在都能正常翻译，表情不会再丢失。', items: ['修复 WhatsApp / Telegram 把输入框表情渲染成图片后读不到文字、导致“带表情就翻译失败”的问题。', '读取输入框改为按节点解析，文本与图片 alt 一起读，原文、译文、回翻、出站比对全部统一。', '比对增加表情容错：去掉表情后文字一致即判定写入成功，不再误报“无法写入文案输入框”。', '翻译线路若丢掉表情，会自动把原文表情补回译文；组合表情按字素簇整体保留，不会被拆散。', '普通聊天输入框带表情时不再被误判为“原文已修改”而关闭确认框。', 'Signal 页面脚本同步改为按节点读取，表情同样不会漏。'] },
  '1.0.72': { summary: '修复 Signal 输入框打不出字，GIF / 图片文案补齐二次确认卡片。', items: ['Signal 输入框可以正常打字了：跨进程挂载的子窗口此前收不到激活消息，Chromium 认为窗口未激活就丢弃键盘和输入法事件；现在由原生宿主补发 WM_ACTIVATE、WM_SETFOCUS 并真正设置焦点。', '挂载完成、切回 Signal 标签、翻译器窗口重新获得焦点时都会自动补激活；后台低频校正，已激活时立即返回，不会抢焦点。', '发 GIF / 图片时文案翻译后弹出二次确认卡片，显示原文、待发送译文和回翻结果，再按回车或点“发送”才真正发出。', '直接点媒体发送按钮同样先翻译再弹卡片，确认后才发出，不会把中文文案跟着图片一起发出去。', '修复媒体草稿回翻静默中断导致卡片一直停在“回翻中、发送不可点”的问题，回翻、发送、结算全链路恢复。', '媒体文案卡片里可以修改译文，修改后自动重新回翻；只有消息真正发出才结算字符。'] },
  '1.0.71': { summary: '发 GIF / 图片时的文案现在也会先翻译再发送，并修复 Signal 无法翻译与输入框失灵。', items: ['所有应用识别媒体预览层里的文案输入框：WhatsApp、Telegram、Signal 发 GIF/图片时，文案会先翻译再发出。','文案框按回车先翻译并等待二次确认，再按回车才发出；直接点发送按钮也会先翻译文案再自动发送。','媒体文案只在确认发出后结算字符，取消预览或未确认都不扣额度。','修复 Signal 页面重载后注入绑定失效导致回车被吞、消息发不出去的问题，绑定丢失时完全放行回车。','Signal 中文输入法提交候选词的回车不再被拦截，确认提示条不再挡住输入框点击。','扩大 Signal 消息识别范围，链接预览卡片里的文字也能翻译；附件文案框同样支持翻译。'] },
  '1.0.70': { summary: '修复内置更新卡在进度条、下载失败的问题，并完成白天模式全界面可读性修复。', items: ['重写更新下载引擎：支持断点续传，连接中断后从已下载字节继续，不再从 0% 重来。','25 秒无数据自动中断并续传，最多重试 12 次；GitHub 直连失败时自动切换加速镜像，安装包仍做 SHA-256 校验。','更新弹窗显示已下载大小、总大小、实时速度和尝试次数，服务器不返回大小时显示已下载字节，不再停在 0%。','新增“取消下载”和“浏览器下载”兜底，更新失败也不会陷入无法更新的死路。','GitHub API 限流时改用 Releases 订阅源获取版本号，并缓存最近一次检查结果。','用真实渲染引擎逐页扫描白天模式下的文字与背景对比度，发现的不达标全部修好，重新扫描 0 处不达标。','白天模式下霓虹强调色原先只有 1.77:1，标签、版本号、头像字母、统计数字几乎看不清；现改为同色系深色版本，达到 4.8:1 以上。','次要说明文字、成功绿、警告黄、危险红在白天模式统一调深，全部达到 4.5:1 以上。','“全部账号”面板、翻译设置弹层跟随主题配色，白底深字不再发灰。','退出翻译器时 Signal 只脱离并隐藏窗口，进程与账号保持运行；关闭标签才结束进程，避免反复扫码。','窗口丢失时先尝试重新接管已有窗口，连续两次失败才重启，连续十次失败进入冷却，不会无限重启。','每 20 秒检查 Signal 页面翻译脚本，Signal 升级或页面重载导致脚本丢失会自动重新注入，无需重启应用。','新增 12 项 Signal 保活与自愈决策测试、9 项注入端到端测试，全部通过。'] },
  '1.0.69': { summary: '修复白天模式下“全部账号”面板看不清的问题。', items: ['“全部账号”面板背景改为跟随主题：白天模式白底深字，深色模式保持深蓝面板。', '搜索框、分组标题、账号名称、“当前”标记、在线状态、关闭按钮和底部统计都按主题配色。', '账号行悬停与当前账号高亮在白天模式改为浅蓝底色，对比度足够。', '“全部账号 / 更多”按钮同样跟随主题，不再出现深色按钮压在浅色工具栏上。'] },
  '1.0.68': { summary: 'Signal 改为页面脚本注入，翻译体验与 WhatsApp / Telegram 完全一致。', items: ['注入 Signal 聊天页面：收到的新消息自动在原文下方显示译文，实线分隔，字体样式跟随统一翻译设置。', 'Signal 输入框按回车先翻译并填回译文，输入框上方显示回翻确认条，再按回车才真正发送，Esc 恢复原文。', '标签顶部“翻译输入框”和 Ctrl+Alt+T 同样直接注入，不再弹出独立确认窗口。', '关闭或更新翻译器时 Signal 继续在后台运行，下次启动直接挂回同一账号窗口，不需要重新扫码。', '新增 Signal 运行看护：窗口丢失、嵌入失败或进程退出会自动重新查找、重新嵌入或后台重启。', '未就绪时不再长时间停在“Signal 已嵌入”占位页，改为显示恢复进度。', '取消、翻译失败、填回失败或未确认发出都不扣字符，只有确认发出后才结算。'] },
  '1.0.67': { summary: 'Signal 统一翻译、Signal 刷新修复、消息大图标操作条、应用中心放大、GIF 关键帧识别。', items: ['Signal 不再有任何专属翻译面板，改用统一翻译设置；按 Ctrl+Alt+T 或标签顶部“翻译输入框”读取输入框并翻译。', 'Signal 翻译结果在置顶确认条中显示原文、译文和回翻校对，确认发送后才结算字符，取消或发送失败不扣字符。', '修复 Signal 刷新按钮点击无反应：现在会重新嵌入窗口，进程丢失时自动重启并挂回当前标签。', '所有网页应用聊天消息下方新增“刷新 / AI 回复 / 复制”大图标操作条，AI 回复只填入输入框不自动发送。', '应用中心卡片图标与文字整体放大，后续新增应用自动沿用同一套样式。', '发送 GIF 图时自动抽取最多 4 个关键帧做视觉文字识别并翻译；无文字时不产生译文也不扣字符。'] },
  '1.0.66': { summary: '优化应用内更新下载速度和进度处理。', items: ['下载使用更大的网络和磁盘缓冲区，减少大安装包的小块写入开销。', '启用 HTTPS 连接复用，并将进度 IPC 节流到约每 200 毫秒一次，避免渲染进程拖慢下载。', '保留断流超时、自动重试和 SHA-256 完整性校验。'] },
  '1.0.65': { summary: '应用中心所有 HTTPS 网页应用统一接入翻译。', items: ['WhatsApp、Telegram 继续使用专用适配器，后续新增 HTTPS 网页应用自动获得统一翻译设置。', '新增通用网页聊天适配器，支持常见消息识别、接收翻译、发送翻译、回翻校对和字符额度结算。', '网页应用继续运行在隔离沙箱 WebView 中；Signal 保持官方原生窗口和 UI Automation 翻译桥接。'] },
  '1.0.64': { summary: '修复 Signal 翻译无法使用的问题，将翻译、填回和发送直接整合到统一翻译设置。', items: ['Signal 标签的“翻译设置”内新增读取当前输入框、翻译、回翻校对、填回 Signal 和确认发送操作。', 'Signal 使用与 WhatsApp、Telegram 相同的翻译通道、语言、字体、标点和字符结算逻辑；发送失败或取消不会扣除字符。', '不再打开独立 Signal 翻译助手窗口，所有操作都在当前 Signal 标签的云端翻译内部面板完成。'] },
  '1.0.63': { summary: '修复更新包下载卡在进度中、无法完成或无法重试的问题。', items: ['下载流增加 45 秒无数据超时和 20 分钟总时限，连接半断开时会主动结束并返回明确错误。', '下载失败会自动清理损坏的临时文件，最多自动重试 3 次，避免留下不完整安装包。', '更新窗口不再永久停留在“下载中”：失败后会显示具体原因并恢复“重试下载”，成功后继续进入安装流程。'] },
  '1.0.62': { summary: '修复 Signal 重启后停在占位页的问题，并统一 Signal 与其他应用的翻译设置。', items: ['更新或异常退出后优先接管仍在运行的同一 Signal 账号进程，窗口句柄失效时自动重新查找并挂回当前标签。', 'Signal 进程退出或挂载失败时自动后台重启，继续使用原账号目录和登录状态，不要求重复扫码。', '移除独立的“Signal翻译助手”入口，Signal 直接使用与 WhatsApp、Telegram 相同的翻译设置、语言、字体、字号、颜色、标点规则和翻译通道。'] },
  '1.0.61': { summary: '应用中心标签持久化升级：重启或更新后自动恢复已打开应用并继续后台运行。', items: ['保存并恢复最近活动的 WhatsApp、Signal、Telegram 标签，标签排序、重命名、翻译设置和多开实例继续保留。', '登录状态确认后自动创建所有已保存的独立 WebView 分区和 Signal 原生账号宿主，无需再次点击应用中心的“打开”。', '非活动应用仍在后台持续运行并接收消息；只有点击应用标签上的 X，才会永久删除该标签及其对应会话数据。'] },
  '1.0.60': { summary: '将完整 Defender 防护启用流程整合到安全中心，无需单独运行 PowerShell。', items: ['安全中心按钮现在会恢复 WinDefend 和 WdNisSvc 服务，并启用核心防护、云端保护、PUA 防护、网络保护和三类 Windows 防火墙。', '各防护步骤分别返回结果，某一项被系统策略或第三方安全软件拦截时会明确显示，不掩盖其他步骤结果。', '不修改 Defender 排除项、不绕过组策略或 Tamper Protection；受控文件夹访问仍需用户单独选择。'] },
  '1.0.59': { summary: '启用防护前自动尝试恢复 WinDefend 服务，解决服务停止导致的 0x800106ba。', items: ['用户确认启用后，先检查 Microsoft Defender 防病毒服务；服务停止但可恢复时自动启动并等待就绪。', '普通权限启动服务失败时仅进行一次受控 UAC，管理员权限下重新执行完整恢复流程。', '如果服务被组策略或第三方安全软件接管，不强行绕过策略，并显示明确原因。'] },
  '1.0.58': { summary: '优化 Defender 启用防护错误处理，识别 0x800106ba 并避免无效的重复 UAC。', items: ['当 Microsoft Defender 引擎停止、被策略禁用或被其他安全软件接管时，显示明确原因和 Windows 安全中心处理建议。', '识别 Set-MpPreference 的 0x800106ba 错误，不再把 Defender 服务不可用误判为普通权限不足。', '只有确实属于权限拒绝的情况才会发起一次受控管理员授权；Defender 引擎不可用时不重复弹出 UAC。'] },
  '1.0.57': { summary: '修复 WhatsApp 发送确认状态，避免未确认期间重复发送并统一额度结算提示。', items: ['发送超过 20 秒仍未确认时，明确提示“未确认消息已发出，系统继续观察中”，并暂时锁定重试按钮，避免重复发送。', '后台继续观察最多 60 秒；晚到的出站消息会自动关闭翻译框并按实际发送结算。', '观察窗口结束仍未确认时，取消预占额度并显示可安全重试的提示；取消、失败和未确认均不扣字符。'] },
  '1.0.56': { summary: '修复启用 Defender 防护时普通权限 PowerShell 返回 PROCESS_FAILED、未进入管理员授权的问题。', items: ['用户确认启用后，普通权限执行失败会自动进入一次受控 UAC 管理员授权重试，兼容只返回退出码 1 的 Windows 版本。', '点击 UAC“是”后重新执行固定启用脚本；取消授权则明确显示防护未修改，不静默提权。'] },
  '1.0.55': { summary: '完善 Windows Defender 集成：启用未启用的实时防护、行为监控和访问防护；扫描后持续读取并展示最终报告。', items: ['安全中心新增“启用未启用的防护”，只恢复 Defender 自身的实时防护、行为监控、访问防护和脚本扫描，并通过 UAC 请求管理员授权。', '快速扫描和完整扫描提交后持续轮询 Defender 状态，扫描完成后显示完成结果、活动威胁数量和详细证据；扫描仍在后台时明确提示，不再把提交成功当成安全结论。', '启用防护和处理威胁均需用户确认，不修改排除项、不接收任意文件路径、不静默提权。'] },
  '1.0.54': { summary: '修复消息已发出却提示“未确认”且卡片不消失的问题，并把聊天列表与对话之间的那条竖线彻底隐藏。', items: ['发送确认改为多重判断：新出现的我方消息、消息数量增加、聊天输入框被页面清空，任意一条成立即确认发出并关闭卡片。', '等待确认延长到 20 秒，超时后继续在后台观察一分钟，消息晚到会自动收卡并按实际发送结算，确实没发出才取消计费。', '确认发出后自动清理输入框残留译文，避免重复发送。', '云端翻译分隔线不再绘制颜色，只在拖动时显示两像素浅蓝线；应用自身在交界处画的边框、投影和细色块也会一并隐藏，退出分栏时原样还原。'] },
  '1.0.53': { summary: '二次确认与回车发送整体优化：卡片不再选中译文、回车无需先点输入框、发出后卡片立即关闭、失败不再把原文塞回输入框；翻译框样式三个选项真正生效，聊天分隔线不再显示竖线。', items: ['确认卡片打开时不再全选译文、不再抢走输入框焦点，直接回车即可发送。', '修复默认回车不能翻译的问题：窗口重新激活或焦点落在页面空白处时，回车同样按输入框内容翻译。', '消息发出后卡片立即关闭，并按消息编号与文字双重判断，避免误报“未观察到出站消息”。', '发送失败不再把中文原文写回输入框，确认发出后会清理输入框残留译文，避免重复内容。', '等待确认时间缩短为 8 秒，提示改为“未确认消息已发出，可重试发送（本次不扣额度）”。', '翻译框样式真正生效：简洁显示译文与回翻、极简只看译文且不请求回翻、详细额外显示原文。', '分隔线不再显示竖线，只保留透明拖动热区，仅在拖动时短暂显示细线；双击仍可恢复默认宽度。'] },
  '1.0.52': { summary: '修复拖动分隔线导致 WhatsApp 会话列表被压窄、聊天区空出一大块的问题；改为整栏调整并自动校验，双击可恢复默认宽度。', items: ['分隔线只调整包含会话列表的整栏，聊天区紧贴左栏，不再出现空白或被挤压。', '每次应用宽度后自动校验对齐与宽度是否生效；布局不对或被应用样式锁死时立刻还原原样式，连续失败则停用该应用的分隔线。', '旧版保存的宽度记录作废，避免升级后沿用导致错乱的数值。', '双击分隔线可恢复默认宽度；分隔线高度与左栏对齐，无法安全分栏的页面不显示分隔线。'] },
  '1.0.51': { summary: '聊天翻译改为独立确认卡片且回车真正发送；取消或未发出不扣字符；账号与额度升级为云端；安全中心接入 Defender 实时保护；Signal 接入翻译；性能提升。', items: ['修复翻译后按回车消息发不出去：二次确认与回翻校对改为输入框上方的独立卡片，原文不再被覆盖，Enter 确认发送、Esc 取消。', '发送翻译先预占、确认发出才扣字符；取消、切换聊天、发送失败或未观察到消息发出时全部退回。', '账号与字符额度改为云端保存，可在其他电脑登录；老用户自动迁移，无需重新登录；新用户赠送 10 万字符；支持无限额度账号。', '安全中心接入 Microsoft Defender：每 60 秒检查活动威胁，发现后询问你是否处理，确认后由 Defender 清除或隔离（需要时弹出 Windows 管理员授权）；新增快速扫描和完整扫描。', 'Signal 桌面端新增翻译助手，与翻译设置联动，支持接收翻译、发送翻译与回翻；只有确认发出才扣字符。', 'WhatsApp、Telegram 聊天分隔线可自由拖动；修复标签栏遮挡应用中心文字；删除重复的“关闭”按钮、额度页“每日字符消耗/申请增加额度”和关于页“运行环境”。', '翻译去重与缓存、慢线路 1.8 秒自动启用备用线路、并发翻译和启动预热，加载与翻译速度提升。'] },
  '1.0.50': { summary: '取消账号休眠：所有打开的账号一直在后台实时运行，新增系统消息通知、未读角标和托盘常驻。', items: ['删除“最多 3 个活跃账号”和长时间不用自动休眠删除的机制，启动后所有账号自动在后台上线，切换账号不再重新加载。', '每条新消息都会弹出 Windows 系统通知，标题显示“账号名 · 联系人”，开启接收翻译时附带中文译文；点击通知直接打开对应账号和聊天。', '网页没有发出通知但未读数增加时，3 秒后自动补发提醒，确保不漏消息；正在查看的账号不重复弹窗。', '任务栏图标显示未读总数红色角标，窗口不在前台时收到消息会闪烁提醒，托盘提示显示未读条数。', '“关闭时最小化到托盘”默认开启，点关闭后缩到托盘继续收消息；后台账号页面异常退出时自动在后台重建。'] },
  '1.0.49': { summary: '应用标签栏重做：删除“应用标签页”标题，账号多了也不用横向滚动查找。', items: ['标签按窗口宽度自动排布，不再出现横向滚动条；放不下的账号收进“更多 N”按钮，当前账号始终显示在标签栏上。', '新增“全部账号”面板：按 WhatsApp、Telegram、Signal 分组列出所有账号，显示在线状态、未读消息和当前账号，可搜索名称快速打开。', '支持快捷键 Ctrl+K 打开全部账号，↑↓ 选择、回车打开、Esc 关闭；面板内可直接关闭账号或添加新账号，右键可重命名。', '“更多”和“全部账号”按钮在有未读消息时显示红点；每个标签前加入应用图标，混排时一眼区分。', '窗口缩放时实时重新计算，左侧账号列布局下仍完整列出所有账号。'] },
  '1.0.48': { summary: '每位新用户赠送 10 万字符额度；翻译通道默认改为 AI 大模型翻译。', items: ['新用户注册后自动获得 10 万永久字符额度，额度变动记录中可查看赠送明细。', '翻译通道默认使用 AI 大模型翻译，在“设置 → AI 翻译设置”中填写服务地址、模型和密钥即可启用。', '未配置或 AI 服务暂时不可用时，自动由智能高速通道（Google 神经网络翻译）接替，聊天翻译不中断，界面会标明当前实际使用的通道。', 'AI 回落期间的译文不会写入 AI 缓存，服务恢复后自动重新使用 AI 翻译。'] },
  '1.0.47': { summary: 'WhatsApp / Telegram 聊天内实时翻译上线，翻译设置全面重做并真正生效，新增字符额度明细页面。', items: ['接收的外文消息会在原文下方画一条实线，实线下方显示中文译文，可一键刷新或复制；打开会话时自动翻译屏幕上的历史记录。', '输入框输入中文后按回车自动翻译成目标语言，并弹出含回翻中文的二次确认；确认无误后再按一次回车发送，Esc 取消。', '英语区分美式、英式和通用三种，美式与英式会自动统一拼写（如 color / colour）。', '翻译设置按市面翻译器重做：发送消息、接收与阅读、账号布局、译文字体四个分区，点开即可看到全部选项，字体、字号、颜色、加粗、斜体实时作用到聊天译文。', '左侧栏新增“字符额度”：显示总额度、累计消耗、余额，按发送翻译、回翻校对、接收翻译、历史记录分类统计，每日消耗和每一笔明细都可筛选查询。', '设置页新增 AI 翻译通道，可选接入兼容 OpenAI 的大模型进一步提升译文质量；相同内容命中本地缓存时不重复扣额度。'] },
  '1.0.46': { summary: 'WhatsApp 回到应用内网页标签并修复二维码刷新；官方 Signal Desktop 真正嵌入标签区域并支持多账号。', items: ['修复 WhatsApp 二维码出不来：不再在 28 秒后自动清理缓存或重建 WebView 打断首次加载，改用标准 Chrome 浏览器标识、去掉自定义 Referer，并关闭后台节流。', 'WhatsApp 二维码过期时自动点击“重新加载二维码”；长时间未出现时只做一次保留缓存的刷新，不会影响已登录会话。', 'Signal 每个标签使用独立账号目录启动官方 Signal Desktop，窗口嵌入当前标签并只显示 Signal 内容，可多开“Signal 2”“Signal 3”等多个账号，也可右键重命名。', '关闭 Signal 标签会先安全退出对应 Signal 进程并彻底删除该账号数据；退出或更新翻译器前会自动安全关闭所有 Signal 实例。', '旧版 WhatsApp Desktop 标签自动迁移回应用内 WhatsApp 并保留名称；安全监控跳过通讯缓存目录，减少主进程卡顿。'] },
  '1.0.45': { summary: 'Signal 与 WhatsApp 官方 Windows Desktop 已支持应用内原生挂载。', items: ['WhatsApp 从软件端 WebView 切换为 Microsoft Store 官方 WhatsApp Desktop，扫码二维码由官方客户端生成。', 'Signal 和 WhatsApp 官方桌面窗口会挂载到云端翻译的应用标签区域，并在窗口调整、最大化和标签切换时同步尺寸。', '保留账户、翻译设置、标签排序和重命名；Telegram 继续使用 WebView。Windows 原生窗口挂载需在 Windows 安装版上验证。'] },
  '1.0.44': { summary: 'Signal 官方配对中心与 WhatsApp 二维码诊断、恢复和桌面版兜底已升级。', items: ['应用内新增 Signal 官方配对中心和官方帮助入口；真实二维码仍由官方 Signal Desktop 生成，不伪造网页登录。', 'WhatsApp 增加二维码候选节点诊断、页面状态摘要和更长的生成等待时间，并继续执行缓存修复与 WebView 重建。', 'WhatsApp WebView 无法恢复时，可从应用内通过 Microsoft Store 官方来源安装并启动 WhatsApp Desktop。'] },
  '1.0.43': { summary: '翻译设置内容全部可见，WhatsApp 二维码恢复升级为 WebView 重建。', items: ['翻译设置取消必须展开才能查看的高级选项，面板改为可滚动且内容不会被固定高度裁切。', '翻译行为明确展示发送消息翻译、接收消息翻译、回车翻译、发送前确认和禁止中文发送。', 'WhatsApp 第一次恢复清理缓存服务数据并忽略缓存重载；第二次恢复直接重建 WebView，成功后会重置恢复计数。'] },
  '1.0.42': { summary: '针对 WhatsApp 二维码假通过和 Signal 安装启动失败进行强制修复。', items: ['WhatsApp 现在只把可见且达到实际尺寸的二维码判定为成功，并在首次恢复时清理 Service Worker、Cache Storage 和 AppCache，同时保留登录 Cookie。', 'Signal 安装明确区分 winget 官方源和 Microsoft Store 官方源；如果 Signal 已安装，点击后直接启动，不再重复安装。', 'Microsoft Store 版 Signal 使用精确应用名称启动，减少系统中存在多个 Signal 类应用时启动错误。'] },
  '1.0.41': { summary: 'WhatsApp 二维码恢复、Signal 官方安装和翻译设置体验进一步优化。', items: ['WhatsApp 增加二维码轮询，首次恢复只清理 WebView 缓存，并使用忽略缓存重载，不删除登录数据。', 'Signal 首选 OpenWhisperSystems.Signal，失败后自动切换官方 Microsoft Store 产品 ID，并返回每个通道的退出码与诊断详情。', '正式构建脚本只生成 Windows 安装版，不再生成免安装 ZIP；Signal 安装后增加启动等待与重试。'] },
  '1.0.40': { summary: '修复翻译设置加粗开关实际渲染和 Electron 内存接口兼容性。', items: ['修复嵌入翻译设置开关被通用开关逻辑重复绑定的问题。', '加粗选项现在会真实保存并应用 700 字重。', '修复部分 Electron 环境中系统内存接口不存在时的控制台错误。'] },
  '1.0.39': { summary: '加入本机账户登录注册，更新保留登录状态。', items: ['首次使用需注册用户名和密码，用户名支持中文；未登录无法进入翻译器。', '账户密码使用主进程 scrypt 哈希保存到本机安全数据目录，不写入网页存储。', '登录状态在应用更新后保留，只有主动退出登录或卸载并清除应用数据后才需要重新登录。'] },
  '1.0.38': { summary: '修复 WhatsApp 二维码恢复、Signal 安装流程，并重新整理翻译设置。', items: ['WhatsApp 使用与 Electron Chromium 匹配的兼容 User-Agent，并增加二维码检测和分阶段连接恢复。', 'Signal 改用官方 winget 包 OpenWhisperSystems.Signal 安装，不再错误指定 Microsoft Store 源。', '翻译设置改为翻译通道，并将字号改为 12、14、16、18、20、24 px 数字选择。'] },
  '1.0.37': { summary: '翻译设置新增译文显示样式自定义，并仅提供 Windows 安装版。', items: ['可自由选择译文字体、字号、文字颜色和加粗效果。', '样式设置按应用窗口保存，并即时预览和生效。', '本版本仅发布 Windows 安装版，移除免安装版。'] },
  '1.0.36': { summary: '新增系统语言切换，支持简体中文和 English。', items: ['设置 → 通用新增系统语言选项，支持简体中文与 English。', '切换语言后，导航、首页、应用中心、设置、安全监控和关于页面会立即更新，并自动保存语言偏好。', '保留 WhatsApp 二维码恢复和 Signal 官方桌面端配对流程。'] },
  '1.0.35': { summary: 'WhatsApp 二维码加载恢复和 Signal 官方桌面端配对流程已优化。', items: ['WhatsApp WebView 改用更兼容的 Chrome 浏览器特征，并增加首屏长时间加载检测、一次性恢复重载和明确的失败提示。', 'Signal 不再打开无法登录的伪 Web 页面；点击后通过 Windows 官方 Microsoft Store 包安装并启动 Signal Desktop，由官方桌面端显示真实配对二维码。', '翻译设置继续保持一屏简洁布局，统一使用稳定高速 AI 翻译方案，所有开关均可自由切换。'] },
  '1.0.34': { summary: '安全监控、通讯加载体验、关闭提示和翻译设置全面升级。', items: ['新增透明实时安全监控，仅覆盖云端翻译自身数据和通讯会话分区，异常时即时提醒并支持用户确认隔离。', 'WhatsApp 与其他通讯标签增加更明确的加载/重连状态；Signal 显示官方桌面端二维码配对说明，不伪造 Web 登录页。', '翻译按钮更名为翻译设置，新增窗口名称、AI 服务、通道、翻译类型、发送消息和标点规则配置。', '关闭标签改用科技蓝确认弹窗，右键编辑名称和标签设置体验同步优化。'] },
  '1.0.33': {
    summary: '通讯应用多开、关闭清理和应用中心返回流程完成优化，品牌图标升级为古风云端风格。',
    items: [
      'WhatsApp、Telegram、Signal 每个标签使用独立会话分区，不再出现“已在另一窗口打开”的提示。',
      '点击标签关闭 X 会先确认；确认后永久关闭该窗口并清理对应登录会话、缓存和本地数据。',
      '删除任务栏返回按钮和 BROWSER WORKSPACE 文案；点击加号回到应用中心，已有标签保持在任务栏中。',
      '放大任务栏应用标签关闭按钮，并将侧栏、关于页、窗口、托盘和安装器图标统一为飘逸古风云端图标。'
    ]
  },
  '1.0.32': {
    summary: '云端翻译应用图标焕新为科技蓝云朵，并同步更新 Windows 安装资源。',
    items: [
      '主窗口、系统托盘、安装包和 Windows 可执行文件统一使用全新的云朵图标。',
      '云朵图标保留科技蓝渐变、网格和翻译连接线元素，提升小尺寸下的辨识度。',
      '延续 1.0.31 的通讯应用多开、导航可用和顶部翻译工具布局优化。'
    ]
  },
  '1.0.31': {
    summary: '通讯应用工作区改为可并行多开，侧边栏可用，翻译工具改为顶部按需显示。',
    items: [
      '打开 WhatsApp、Telegram 或 Signal 后，仍可点击首页、设置、安全诊断和关于等侧边栏入口。',
      '同一个通讯应用现在可以建立多个独立标签实例，互不覆盖。',
      '翻译工具从右侧抽屉调整为通讯页面上方区域，默认关闭；主界面窗口和字体同步放大。',
      '移除不需要的独立翻译工作区入口，保留通讯应用内按需翻译功能。'
    ]
  },
  '1.0.30': {
    summary: '通讯应用界面改为应用本体全屏显示，翻译工具改为按需弹出。',
    items: [
      'WhatsApp、Telegram、Signal 默认占满云端翻译工作区，不再固定显示右侧翻译面板。',
      '删除 SOURCE CHANNEL、BROWSER WORKSPACE 等混合工作台视觉干扰，保留顶部应用标签栏和加号。',
      '点击顶部“翻译”按钮后才打开翻译抽屉，再次点击即可关闭，不影响通讯页面操作。'
    ]
  },
  '1.0.29': {
    summary: '翻译工作区、真实 Provider 接入、历史管理和 WebView 连续崩溃保护已上线。',
    items: [
      '新增独立翻译工作区，支持语言交换、快捷键、复制译文、字符计数和翻译历史回填。',
      '支持 OpenAI-compatible HTTPS 翻译服务；未配置或请求失败时自动回退到演示译文和本地缓存。',
      'WebView 连续异常退出达到阈值后暂停自动恢复，手动重连可解除熔断，避免无限重启。'
    ]
  },
  '1.0.28': {
    summary: '新增安全诊断中心和用户确认式风险隔离，优先检测、告警和保护数据安全。',
    items: [
      '新增远程调试参数、WebView 隔离策略、更新来源和核心文件完整性检查。',
      '应用数据目录发现可疑脚本或二进制文件时，仅展示证据并等待用户逐项确认。',
      '确认后只会将应用自身数据目录中的文件移动到专属隔离目录，不自动删除系统文件、注册表或 WMI 项目。'
    ]
  },
  '1.0.27': {
    summary: '加入翻译缓存、离线回退、WebView 崩溃恢复和远程页面安全加固。',
    items: [
      '最近 500 条翻译结果保存在本地，断网时优先返回已有缓存。',
      '单个 WebView 渲染进程异常退出时自动恢复，不影响主翻译器和其他标签。',
      '远程 WebView 仅允许白名单 HTTPS 域名，并强制关闭 Node.js 能力和页面权限。'
    ]
  },
  '1.0.25': {
    summary: '新增自适应性能保护，系统内存紧张时自动降低后台 WebView 并发。',
    items: [
      '根据系统可用内存动态调整常驻 WebView 数量，避免内存压力拖慢翻译器。',
      '窗口隐藏或最小化时自动暂停后台 WebView 活动，恢复显示后保留当前标签即时响应。',
      '继续保持后台节流和最近使用标签回收，优先保证当前翻译和当前应用标签流畅。'
    ]
  },
  '1.0.24': {
    summary: '多应用标签页内存扩展和后台运行效率已优化。',
    items: [
      '后台 WebView 自动启用节流，减少不可见应用的 CPU 和网络活动。',
      '默认只保留最近使用的 3 个 WebView 常驻，其他标签按需休眠并快速恢复。',
      '休眠标签保留名称、排序、主题、URL 和登录分区，不影响标签栏个性化设置。'
    ]
  },
  '1.0.23': {
    summary: '标签栏新增独立主题与强调色定制，并完成多应用性能测量。',
    items: [
      '右键任意应用标签，可编辑名称、切换深色或浅色标签栏。',
      '支持为每个应用标签选择赛博青、电光蓝、幻紫、霓虹绿或品红强调色。',
      '三个独立 WebView 同时加载时完成内存和切换性能测试，测试报告已保存。'
    ]
  },
  '1.0.22': {
    summary: '应用中心窗口改为浏览器式全屏标签页。',
    items: [
      '打开应用后，应用内容现在占据云端翻译的整个主工作区。',
      '顶部保留浏览器式应用标签栏，支持切换、关闭、添加和拖动排序。',
      '移除右侧停靠翻译面板，减少界面分割，让当前应用成为主要操作区域。'
    ]
  },
  '1.0.21': {
    summary: '首页、应用中心和应用内工作区完成重新设计。',
    items: [
      '首页改为集中展示版本公告与运行环境，移除快速翻译和快速开始模块。',
      '应用中心取消筛选与安装状态，点击应用即可在内部独立窗口中打开。',
      '应用内任务栏支持添加应用、右键编辑名称和拖动排序，窗口状态彼此独立。',
      '取消固定 60 秒轮询，改为在启动、恢复显示、获得焦点和用户操作后快速检查更新。'
    ]
  },
  '1.0.20': {
    summary: '应用中心已取消模拟安装，改为真实 Windows 安装流程。',
    items: [
      'WhatsApp、Signal、Telegram 使用官方 Microsoft Store 包标识安装。',
      '通过 Windows winget 执行真实下载和安装，并回传安装进度。',
      '移除模拟安装定时器和模拟启动 IPC；Windows 以外系统会明确提示不支持。'
    ]
  },
  '1.0.19': {
    summary: '本次版本集中修复状态、更新、安全和通讯工作区问题。',
    items: [
      '应用中心安装状态持久化，翻译请求和更新下载状态按请求/版本隔离。',
      '通讯应用使用独立 WebView 标签，支持更可靠的切换、关闭和刷新。',
      '更新安装退出流程、下载完整性校验、临时文件和网络超时机制已优化。',
      '收紧远程 WebView 导航、弹窗和更新资产来源，增加窄窗口布局支持。'
    ]
  },
  '1.0.18': {
    summary: '更新提示和安装流程已进一步优化。',
    items: [
      '缩小发现新版本提示栏，减少对翻译工作的占用。',
      '确认安装时先通过 Windows 系统 Shell 启动安装器，再安全关闭旧版窗口。',
      '安装器启动失败时保留窗口并显示明确错误，不再出现窗口关闭但没有反应。'
    ]
  },
  '1.0.17': {
    summary: '通讯应用打开界面已改为翻译器式工作台。',
    items: [
      '通讯内容与实时翻译面板采用双栏布局，避免原始网页铺满工作区。',
      '可选择源语言和目标语言，输入消息后在右侧查看译文。',
      '整体界面统一使用云端翻译的科技蓝风格。'
    ]
  },
  '1.0.16': {
    summary: '更新安装和设置界面已优化。',
    items: [
      '缩小底部更新提示，减少对正常使用的干扰。',
      '修复点击确认安装后窗口关闭但安装器未启动的问题。',
      '删除组件模板，将通知和开机自启动开关移入设置通用。',
      '简化关于页面，保留干净、安全、注重隐私的产品介绍。'
    ]
  },
  '1.0.15': {
    summary: '自动更新现已由系统强制开启并近实时同步。',
    items: [
      '自动检查更新无法关闭，避免错过重要版本和安全修复。',
      '启动时立即检查 GitHub Releases，应用恢复显示或重新获得焦点时自动检查。',
      '检测到新版本后会在软件内部显示更新提示，不需要手动回到下载页面。'
    ]
  },
  '1.0.14': {
    summary: '应用内工作区和系统托盘功能已优化。',
    items: [
      '通讯应用改为右侧停靠工作区，左侧翻译端仍可正常操作，不再全屏遮挡。',
      '开启关闭时最小化到托盘后，点击关闭会隐藏窗口并显示系统托盘图标。',
      '托盘菜单支持恢复云端翻译或完全退出程序。'
    ]
  },
  '1.0.13': {
    summary: '自动检测更新和托盘设置开关已修复。',
    items: [
      '修复自动检查更新开关被重复监听、点击后状态不同步的问题。',
      '启用关闭时最小化到托盘开关，现在可以正常点击并保存设置。',
      '优化设置页开关状态与本地配置的同步。'
    ]
  },
  '1.0.12': {
    summary: '应用中心通讯应用已升级为应用内标签页。',
    items: [
      '打开 WhatsApp、Signal、Telegram 后，会在翻译端上方创建独立标签页。',
      '支持多个通讯应用标签之间快速切换。',
      '可以单独关闭标签页，不会关闭云端翻译主程序。'
    ]
  },
  '1.0.11': {
    summary: '修复更新安装时无法打开要写入的文件问题。',
    items: [
      '确认安装前会安全关闭旧版云端翻译，释放程序和资源文件。',
      '安装器会自动处理残留的旧进程并等待文件句柄释放。',
      '升级完成后重新打开云端翻译即可使用新版本。'
    ]
  },
  '1.0.10': {
    summary: '更新流程已改为底部非阻塞更新栏。',
    items: [
      '更新提示固定显示在软件底部，不会遮挡翻译器和其他功能。',
      '点击更新后后台下载，下载期间仍可正常使用云端翻译。',
      '下载完成后需要用户点击“确认安装”才会启动新版安装程序。'
    ]
  },
  '1.0.9': {
    summary: '自动更新机制已全面优化。',
    items: [
      '应用启动时会主动检查 GitHub Releases，运行期间也会定时检查新版本。',
      '关于页面的“检查更新”按钮现在会真正执行远程检查，并在应用内显示结果。',
      '新增防重复检查与防重复弹窗逻辑，更新提示和下载状态更加稳定。'
    ]
  },
  '1.0.8': {
    summary: '通讯应用窗口和 WhatsApp WebView 已完成优化。',
    items: [
      '通讯应用现在会在云端翻译主窗口顶部的应用内窗口中打开，不再独占外部窗口。',
      'WhatsApp WebView 改用标准 Chrome 用户代理，修复部分环境下出现 4xx Client Error 的问题。',
      '新增应用内页面加载失败提示，可通过刷新按钮重新加载。'
    ]
  },
  '1.0.7': {
    summary: '欢迎使用云端翻译 v1.0.7，以下是本次更新的主要改动。',
    items: [
      '新增版本更新公告，升级后首次打开翻译器会展示本次版本的改动内容。',
      '公告支持已读记忆，点击“知道了”后不会重复弹出。',
      '优化新版本功能说明，让每次升级内容更加清晰。'
    ]
  },
  '1.0.6': {
    summary: '本次更新让版本升级更直观、更安心。',
    items: [
      '新增应用内更新下载进度，点击立即更新后可在云端翻译内查看下载状态。',
      '更新包下载完成后自动启动 Windows 安装程序，确认系统权限即可完成升级。',
      '优化更新失败提示与安装状态反馈，升级过程更加清晰。'
    ]
  },
  '1.0.5': {
    summary: '本次更新完善了远程更新能力。',
    items: [
      '接入 GitHub Releases 远程版本检测。',
      '支持从更新提示中下载并启动新版安装程序。',
      '保留应用内 WhatsApp WebView 通讯窗口。'
    ]
  }
};

const DEFAULT_SETTINGS = {
  theme: 'dark',       // light | dark | system
  accent: 'cyber',
  motion: true,
  grid: true,
  autoUpdate: true,
  minimizeToTray: true,
  notifications: true,
  bgRunV1: true,
  autoStart: false,
  language: 'zh-CN',
  translationProvider: 'demo',
  translationEndpoint: '',
  translationModel: '',
  translationApiKey: '',
  sharedTranslation: null,
  accountPosition: 'top',
  accountGroup: true
};

const PAGE_TITLES = {
  home: '首页',
  translate: '翻译工作区',
  appcenter: '应用中心',
  quota: '字符额度',
  settings: '设置',
  security: '安全诊断',
  about: '关于'
};
const PAGE_TITLES_EN = { home: 'Home', translate: 'Translator', appcenter: 'App Center', quota: 'Character Quota', settings: 'Settings', security: 'Security', about: 'About' };

const THEME_LABELS = { dark: '赛博深色', light: '冰川浅色' };
const THEME_LABELS_EN = { dark: 'Cyber Dark', light: 'Glacier Light' };

let settings = loadSettings();
const startedAt = Date.now();
let currentAppInfo = null;
let updateCheckInFlight = false;
let promptedUpdateVersion = '';
const updateStates = new Map();
let activeUpdateVersion = '';

/* ---------------------------- 设置存取 ---------------------------- */

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    // v1.0.50：所有账号改为后台常驻，旧用户一次性开启“关闭时缩到托盘”，之后尊重用户的选择。
    if (!parsed.bgRunV1) {
      parsed.minimizeToTray = true;
      parsed.bgRunV1 = true;
      try { localStorage.setItem(STORE_KEY, JSON.stringify(parsed)); } catch { /* 忽略存储异常 */ }
    }
    return { ...DEFAULT_SETTINGS, ...parsed, language: parsed.language === 'en-US' ? 'en-US' : 'zh-CN', autoUpdate: true };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(settings));
  } catch {
    /* 忽略存储异常 */
  }
}

let authMode = 'login';
function setAuthMode(mode) {
  authMode = mode === 'register' ? 'register' : 'login';
  const register = authMode === 'register';
  $('#authLoginTab')?.classList.toggle('is-active', !register); $('#authRegisterTab')?.classList.toggle('is-active', register);
  $('#authTitle').textContent = register ? '创建云端翻译账号' : '登录云端翻译';
  $('#authSubtitle').textContent = register ? '注册后即可进入你的翻译工作区。' : '登录后继续使用你的翻译工作区和应用中心。';
  $('#authSubmit').textContent = register ? '注册并进入' : '登录';
  $('#authPassword').setAttribute('autocomplete', register ? 'new-password' : 'current-password');
  $('#authHint').textContent = register ? '注册即创建云端账号，新用户赠送 10 万字符。密码只以不可逆加密形式保存，任何人都无法查看明文。' : '登录状态保存在本机安全数据目录中，更新应用不会清除登录状态。';
  $('#authError').hidden = true;
}
function showAuthError(message) {
  const error = $('#authError'); if (!error || !message) return;
  error.textContent = message; error.hidden = false;
}
function setAuthGate(authenticated, username = '') {
  const gate = $('#authGate'); if (!gate) return;
  gate.hidden = Boolean(authenticated);
  if (authenticated) {
    $('#currentUsername').textContent = username || '本地用户'; $('#authPassword').value = '';
    if (typeof scheduleEmbeddedWarmup === 'function') scheduleEmbeddedWarmup();
    // 元数据已经在 init() 中恢复；认证完成后立即显示最近活动标签，用户无需再次点击“打开”。
    if (typeof restoreEmbeddedWorkspace === 'function') setTimeout(restoreEmbeddedWorkspace, 0);
  }
}
async function initializeAuth() {
  const state = await api.authStatus?.().catch?.(() => null);
  if (state?.authenticated) { setAuthGate(true, state.username); return; }
  setAuthMode(state?.hasAccount ? 'login' : 'register'); setAuthGate(false);
}
function bindAuthEvents() {
  $('#authLoginTab')?.addEventListener('click', () => setAuthMode('login'));
  $('#authRegisterTab')?.addEventListener('click', () => setAuthMode('register'));
  $('#authForm')?.addEventListener('submit', async (event) => {
    event.preventDefault(); const submit = $('#authSubmit'); const error = $('#authError');
    const username = $('#authUsername').value.trim(); const password = $('#authPassword').value;
    submit.disabled = true; submit.textContent = authMode === 'register' ? '注册中…' : '登录中…'; error.hidden = true;
    const result = authMode === 'register' ? await api.authRegister?.({ username, password }).catch?.(() => null) : await api.authLogin?.({ username, password }).catch?.(() => null);
    submit.disabled = false; submit.textContent = authMode === 'register' ? '注册并进入' : '登录';
    if (!result?.ok) { error.textContent = result?.error || '账户操作失败，请稍后重试。'; error.hidden = false; return; }
    setAuthGate(true, result.username); toast(result.notice || (authMode === 'register' ? '云端账号已创建，赠送 10 万字符' : '登录成功'), result.notice ? 'warn' : 'success');
    if (typeof renderQuotaPage === 'function') Promise.resolve(renderQuotaPage()).catch(() => null);
  });
  $('#btnLogout')?.addEventListener('click', async () => { await api.authLogout?.().catch?.(() => null); $('#authUsername').value = ''; $('#authPassword').value = ''; setAuthMode('login'); setAuthGate(false); toast('已退出登录', 'success'); });
  // 管理员停用账号、重置密码或撤销会话后，云端会使本机登录失效：立即回到登录页并说明原因。
  api.onAuthChanged?.((state) => {
    if (!state) return;
    const gate = $('#authGate');
    if (state.authenticated) { if (state.username && $('#currentUsername')) $('#currentUsername').textContent = state.username; return; }
    if (gate && gate.hidden) {
      setAuthMode('login'); setAuthGate(false);
      if ($('#authUsername') && state.username) $('#authUsername').value = state.username;
      const reason = state.cloudStatus === 'disabled' ? '该账号已被停用，如有疑问请联系客服。' : state.cloudStatus === 'revoked' ? '登录状态已失效（密码可能已被重置），请使用新密码重新登录。' : '登录状态已失效，请重新登录。';
      showAuthError(reason); toast(reason, 'warn');
    }
  });
}

function applyLanguage() {
  const en = settings.language === 'en-US';
  const text = (selector, zh, english) => { const node = $(selector); if (node) node.textContent = en ? english : zh; };
  const attr = (selector, name, zh, english) => { const node = $(selector); if (node) node.setAttribute(name, en ? english : zh); };
  document.documentElement.lang = en ? 'en' : 'zh-CN';
  const nav = { home: ['首页', 'Home'], appcenter: ['应用中心', 'App Center'], quota: ['字符额度', 'Quota'], settings: ['设置', 'Settings'], security: ['安全监控', 'Security'], about: ['关于', 'About'] };
  Object.entries(nav).forEach(([page, labels]) => text(`.nav-item[data-page="${page}"] span`, labels[0], labels[1]));
  text('#page-home .hero-sub', '多语言即时互译工作台。界面框架、主题系统与应用中心已就绪，打开应用即可在同一工作区内处理沟通内容。', 'An instant multilingual translation workspace with an integrated app center for everyday communication.');
  text('#btnGoAppCenter', '进入应用中心', 'Open App Center');
  text('#page-appcenter .page-head h1', '应用中心', 'App Center');
  text('#page-appcenter .page-head p', 'WhatsApp 和 Telegram 在云端翻译内部打开；Signal 使用官方桌面端显示真实二维码。', 'WhatsApp and Telegram open inside Cloud Translate; Signal uses the official desktop app for its real QR code.');
  attr('#appSearch', 'placeholder', '搜索应用或标签…', 'Search apps or tags…');
  text('#appEmpty p', '没有匹配的应用，换个关键词试试。', 'No matching apps. Try another keyword.');
  text('#page-settings .page-head h1', '设置', 'Settings');
  text('#page-settings .page-head p', '所有偏好保存在本地，重启应用后自动恢复。', 'Preferences are stored locally and restored after restart.');
  text('#page-security .page-head h1', '安全实时监控中心', 'Security Monitor');
  text('#page-security .page-head p', '透明监控云端翻译自身数据与通讯会话分区。发现异常时立即提醒，由你确认处理。', 'Cloud Translate data and communication sessions are monitored transparently. You decide how to handle alerts.');
  text('#page-security .security-summary .stat-label', '安全防护', 'Protection');
  text('#securityScore', '持续监测中', 'Monitoring');
  text('#securityScanMeta', '仅监控云端翻译自身数据和通讯会话分区，发现风险时提醒你确认处理。', 'Only Cloud Translate data and communication sessions are monitored. You decide how to handle alerts.');
  text('#page-security .security-live-indicator', '监控中', 'Monitoring');
  text('#btnSecurityScan', '运行应用自检', 'Run app self-check');
  text('#page-security .security-windows-card .card-head h2', 'Windows 系统安全状态', 'Windows security status');
  text('#page-security .security-windows-card .stat-label:nth-of-type(1)', 'Microsoft Defender', 'Microsoft Defender');
  text('#page-security .security-windows-card .stat-label:nth-of-type(2)', 'Windows 防火墙', 'Windows Firewall');
  text('#securityDefenderStatus', '待检查', 'Not checked');
  text('#securityFirewallStatus', '待检查', 'Not checked');
  text('#defenderScopeNote', '以下内容来自 Windows Defender 官方 cmdlet，代表整机 Defender 状态，不是云端翻译自己的文件扫描。', 'This view is returned by official Windows Defender cmdlets and describes device-level Defender state, not Cloud Translate file scanning.');
  text('#btnWindowsSecurityCheck', '立即检查', 'Check now');
  text('#btnOpenWindowsSecurity', '打开 Windows 安全中心', 'Open Windows Security');
  text('#page-about .page-head h1', '关于', 'About');
  text('#page-about .page-head p', '云端翻译 · Cloud Translate', 'Cloud Translate');
  text('#btnCheckUpdate', '检查更新', 'Check for updates');
  text('#themeLabel', en ? THEME_LABELS_EN[resolvedTheme()] : THEME_LABELS[resolvedTheme()], en ? THEME_LABELS_EN[resolvedTheme()] : THEME_LABELS[resolvedTheme()]);
  text('#statTheme', en ? THEME_LABELS_EN[resolvedTheme()] : THEME_LABELS[resolvedTheme()], en ? THEME_LABELS_EN[resolvedTheme()] : THEME_LABELS[resolvedTheme()]);
  text('#themeSegment button[data-theme-value="light"]', '浅色', 'Light');
  text('#themeSegment button[data-theme-value="dark"]', '深色', 'Dark');
  text('#themeSegment button[data-theme-value="system"]', '跟随系统', 'System');
  text('#embeddedTranslateToggle', $('#embeddedAppPanel')?.classList.contains('translation-open') ? '关闭设置' : '翻译设置', $('#embeddedAppPanel')?.classList.contains('translation-open') ? 'Close settings' : 'Translation settings');
  text('#embeddedReload', '刷新', 'Refresh');

  const settingRows = $$('#page-settings .setting-row');
  const rows = en ? [
    ['Theme mode', 'Cyber Dark / Glacier Light, or follow the system.'],
    ['Neon accent', 'Used for highlights, buttons and effects.'],
    ['Background grid', 'Show the tech grid and scan-line atmosphere.'],
    ['Interface motion', 'Disable transitions and light effects to reduce motion.'],
    ['System language', 'Choose the Cloud Translate display language. The choice is saved.'],
    ['Enable notifications', 'Allow update and runtime status notifications.'],
    ['Start with system', 'Launch Cloud Translate automatically when you sign in to Windows.'],
    ['Minimize to tray on close', 'Keep Cloud Translate running in the background for quick recovery.'],
    ['Automatic update checks', 'Sync versions on startup, restore and focus, then notify you about updates.'],
    ['Reset all settings', 'Restore the default theme, accent and motion preferences.']
  ] : [
    ['主题模式', '赛博深色 / 冰川浅色，或跟随系统。'],
    ['霓虹主题色', '用于高亮、按钮与光效。'],
    ['背景网格', '显示科技网格与扫描线氛围。'],
    ['界面动效', '关闭后减少过渡与光效动画。'],
    ['系统语言', '切换云端翻译界面的显示语言，重启后仍会保留。'],
    ['启用通知', '允许云端翻译显示更新和运行状态通知。'],
    ['开机自启动', '登录 Windows 后自动启动云端翻译。'],
    ['关闭时最小化到托盘', '开启后保留云端翻译在后台运行，方便快速恢复窗口。'],
    ['自动检查更新', '应用启动、恢复显示或重新获得焦点时自动同步版本，发现更新后立即提醒。'],
    ['重置全部设置', '恢复默认主题、霓虹色与动效偏好。']
  ];
  settingRows.forEach((row, index) => {
    const strong = $('.setting-text strong', row); const paragraph = $('.setting-text p', row); const copy = rows[index];
    if (strong && copy) { if (index === 8 && strong.firstChild) strong.firstChild.nodeValue = `${copy[0]} `; else strong.textContent = copy[0]; }
    if (paragraph && copy) paragraph.textContent = copy[1];
  });
  text('#page-settings > .card:nth-of-type(2) .card-head h2', '外观', 'Appearance');
  text('#page-settings > .card:nth-of-type(3) .card-head h2', '通用', 'General');
  const forcedTag = $('.tag', settingRows[8]); if (forcedTag) forcedTag.textContent = en ? 'Always on' : '系统强制开启';
  text('#btnReset', '重置', 'Reset');
  const languageSelect = $('#systemLanguage');
  if (languageSelect) { languageSelect.value = settings.language; languageSelect.setAttribute('aria-label', en ? 'System language' : '系统语言'); }
  const titles = en ? PAGE_TITLES_EN : PAGE_TITLES;
  const activePage = $('.page.is-active')?.id?.replace('page-', '');
  if (activePage && titles[activePage]) $('#pageTitle').textContent = titles[activePage];
  if (typeof renderApps === 'function' && $('#appGrid')) renderApps();
}

/* ---------------------------- 主题 ---------------------------- */

function resolvedTheme() {
  if (settings.theme === 'system') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return settings.theme;
}

function applyTheme() {
  settings.autoUpdate = true;
  const theme = resolvedTheme();
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.accent = settings.accent;
  root.dataset.motion = settings.motion ? 'on' : 'off';
  root.dataset.grid = settings.grid ? 'on' : 'off';
  if (api.platform) root.dataset.platform = api.platform;

  const label = THEME_LABELS[theme];
  $('#themeLabel').textContent = label;
  $('#statTheme').textContent = label;
  $('[data-theme-icon="dark"]').hidden = theme === 'light';
  $('[data-theme-icon="light"]').hidden = theme !== 'light';

  $$('#themeSegment button').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.themeValue === settings.theme);
  });
  $$('#swatches button').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.accent === settings.accent);
  });
  $('#gridSwitch').classList.toggle('is-on', settings.grid);
  $('#gridSwitch').setAttribute('aria-checked', String(settings.grid));
  $('#motionSwitch').classList.toggle('is-on', settings.motion);
  $('#motionSwitch').setAttribute('aria-checked', String(settings.motion));
  $('#autoUpdateSwitch').classList.add('is-on');
  $('#autoUpdateSwitch').disabled = true;
  $('#autoUpdateSwitch').setAttribute('aria-disabled', 'true');
  $('#autoUpdateSwitch').setAttribute('aria-checked', String(settings.autoUpdate));
  $('#traySwitch').classList.toggle('is-on', settings.minimizeToTray);
  $('#traySwitch').setAttribute('aria-checked', String(settings.minimizeToTray));
  $('#notificationSwitch').classList.toggle('is-on', settings.notifications);
  $('#notificationSwitch').setAttribute('aria-checked', String(settings.notifications));
  $('#autoStartSwitch').classList.toggle('is-on', settings.autoStart);
  $('#autoStartSwitch').setAttribute('aria-checked', String(settings.autoStart));

  if (api.setNativeTheme) {
    Promise.resolve(api.setNativeTheme(settings.theme)).catch(() => {});
  }
  applyLanguage();
}

function syncNativeSettings() {
  if (api.setMinimizeToTray) {
    Promise.resolve(api.setMinimizeToTray(settings.minimizeToTray)).catch(() => {});
  }
  if (api.setAutoStart) {
    Promise.resolve(api.setAutoStart(settings.autoStart)).catch(() => {});
  }
}

window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
  if (settings.theme === 'system') applyTheme();
});

/* ---------------------------- 路由 ---------------------------- */

function updateEmbeddedToolbarReservation() {
  const panel = $('#embeddedAppPanel');
  const main = $('.main');
  if (!main) return;
  const toolbar = $('.embedded-toolbar', panel || undefined);
  const reserve = panel && !panel.hidden && panel.classList.contains('app-center-mode')
    ? Math.ceil(toolbar?.getBoundingClientRect().height || toolbar?.offsetHeight || 0)
    : 0;
  main.classList.toggle('has-embedded-toolbar', reserve > 0);
  main.style.setProperty('--embedded-toolbar-reserve', `${reserve}px`);
}

function goTo(page) {
  if (!PAGE_TITLES[page]) return;
  const panel = $('#embeddedAppPanel');
  if (page !== 'appcenter') {
    panel.hidden = true;
    panel.classList.remove('app-center-mode');
  } else if (embeddedTabs.size && activeEmbeddedTab) {
    panel.hidden = false;
    panel.classList.add('app-center-mode');
  }
  updateEmbeddedToolbarReservation();
  $$('.page').forEach((el) => el.classList.toggle('is-active', el.id === `page-${page}`));
  $$('.nav-item').forEach((el) => el.classList.toggle('is-active', el.dataset.page === page));
  $('#pageTitle').textContent = (settings.language === 'en-US' ? PAGE_TITLES_EN : PAGE_TITLES)[page];
  $('#content').scrollTop = 0;
  if (page === 'quota' && typeof renderQuotaPage === 'function') renderQuotaPage();
  if (typeof window.securityProtectionOnPage === 'function') window.securityProtectionOnPage(page);
  if (typeof syncAllNativeTabsNow === 'function') syncAllNativeTabsNow();
}

/* ---------------------------- 时钟 ---------------------------- */

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

function greetingByHour(hour) {
  if (hour < 5) return '夜深了';
  if (hour < 9) return '早上好';
  if (hour < 12) return '上午好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

function tickClock() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  $('#clockTime').textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  $('#clockDate').textContent =
    `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(now.getDate())} · ${WEEKDAYS[now.getDay()]}`;
  $('#greetingText').textContent = greetingByHour(now.getHours());

  const sec = Math.floor((Date.now() - startedAt) / 1000);
  const mins = Math.floor(sec / 60);
  const hours = Math.floor(mins / 60);
  $('#statUptime').textContent = hours > 0
    ? `${hours}h ${mins % 60}m`
    : mins > 0 ? `${mins}m ${sec % 60}s` : `${sec}s`;
}

/* ---------------------------- Toast ---------------------------- */

function toast(message, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`.trim();
  el.textContent = message;
  $('#toastWrap').appendChild(el);
  setTimeout(() => {
    el.classList.add('is-out');
    setTimeout(() => el.remove(), 220);
  }, 2400);
}

/* ---------------------------- 翻译演示 ---------------------------- */

const LANG_NAMES = { auto: '自动检测', zh: '中文', en: 'English', ja: '日本語', ko: '한국어', fr: 'Français' };
const TRANSLATION_CACHE_KEY = 'cloudtranslate.translation-cache.v1';
const TRANSLATION_CACHE_LIMIT = 500;
const TRANSLATION_HISTORY_KEY = 'cloudtranslate.translation-history.v1';
const TRANSLATION_HISTORY_LIMIT = 200;

// 演示用固定译文；接入真实引擎后替换 translate() 即可
const DEMO_RESULT = {
  en: 'Hello, world! Nice to meet you.',
  zh: '你好，世界！很高兴见到你。',
  ja: 'こんにちは、世界！はじめまして。',
  ko: '안녕하세요, 세상! 만나서 반갑습니다.',
  fr: 'Bonjour le monde ! Ravi de vous rencontrer.'
};
let translationRequestId = 0;
let embeddedTranslationRequestId = 0;

function loadTranslationCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(TRANSLATION_CACHE_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}
function saveTranslationCache(cache) {
  try { localStorage.setItem(TRANSLATION_CACHE_KEY, JSON.stringify(cache)); } catch { /* 缓存空间不足时不影响翻译 */ }
}
function translationCacheKey(text, source, target) {
  return `${source}\u0000${target}\u0000${text}`;
}
function readCachedTranslation(text, source, target) {
  return loadTranslationCache()[translationCacheKey(text, source, target)]?.result || '';
}
function writeCachedTranslation(text, source, target, result) {
  const cache = loadTranslationCache();
  cache[translationCacheKey(text, source, target)] = { result, updatedAt: Date.now() };
  const entries = Object.entries(cache).sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0)).slice(0, TRANSLATION_CACHE_LIMIT);
  saveTranslationCache(Object.fromEntries(entries));
}

function loadTranslationHistory() { try { const raw = JSON.parse(localStorage.getItem(TRANSLATION_HISTORY_KEY) || '[]'); return Array.isArray(raw) ? raw : []; } catch { return []; } }
function saveTranslationHistory(history) { try { localStorage.setItem(TRANSLATION_HISTORY_KEY, JSON.stringify(history.slice(0, TRANSLATION_HISTORY_LIMIT))); } catch { /* 忽略存储异常 */ } }
function addTranslationHistory(entry) { const history = loadTranslationHistory().filter((item) => !(item.text === entry.text && item.source === entry.source && item.target === entry.target)); history.unshift({ ...entry, createdAt: Date.now() }); saveTranslationHistory(history); renderTranslationHistory(); }
function renderTranslationHistory() {
  const root = $('#translationHistory'); if (!root) return;
  const history = loadTranslationHistory();
  if (!history.length) { root.innerHTML = '<span class="muted">暂无翻译记录。</span>'; return; }
  root.innerHTML = history.slice(0, 20).map((item, index) => `<button class="history-item" data-history-index="${index}"><span><b>${String(item.text).slice(0, 80)}</b><small>${LANG_NAMES[item.source] || item.source} → ${LANG_NAMES[item.target] || item.target} · ${item.provider === 'online' ? '在线' : '缓存/演示'}</small></span><em>${new Date(item.createdAt).toLocaleString()}</em></button>`).join('');
  $$('.history-item', root).forEach((button) => button.addEventListener('click', () => { const item = history[Number(button.dataset.historyIndex)]; if (!item) return; $('#sourceText').value = item.text; $('#sourceLang').value = item.source; $('#targetLang').value = item.target; $('#outputText').textContent = item.result; $('#outputText').classList.add('has-result'); updateCharCount(); goTo('translate'); }));
}
function updateTranslationProviderStatus() {
  const status = $('#translationProviderStatus'); const select = $('#translationProvider');
  if (!status || !select) return;
  select.value = settings.translationProvider || 'demo';
  $('#translationEndpoint').value = settings.translationEndpoint || '';
  $('#translationModel').value = settings.translationModel || '';
  $('#translationApiKey').value = settings.translationApiKey || '';
  status.textContent = settings.translationProvider === 'openai' ? '真实 HTTPS Provider' : '本地演示 Provider';
}

function updateCharCount() {
  const len = $('#sourceText').value.length;
  $('#charCount').textContent = `${len} / 2000`;
}

async function translate() {
  const text = $('#sourceText').value.trim();
  if (!text) {
    toast('请先输入需要翻译的内容', 'warn');
    return;
  }
  const target = $('#targetLang').value;
  const source = $('#sourceLang').value;
  const output = $('#outputText');
  const requestId = ++translationRequestId;
  const sourceSnapshot = text;
  const targetSnapshot = target;
  output.textContent = '正在翻译…';
  output.classList.remove('has-result');

  const cached = readCachedTranslation(sourceSnapshot, source, target);
  if (cached) {
    output.textContent = cached;
    output.classList.add('has-result');
    toast(navigator.onLine === false ? '已使用离线缓存译文' : '已使用本地缓存译文', 'success');
    addTranslationHistory({ text: sourceSnapshot, source, target, result: cached, provider: 'cache' });
    return;
  }
  if (navigator.onLine === false) {
    output.textContent = '当前处于离线状态，暂无该内容的缓存译文。';
    output.classList.add('has-result');
    toast('当前离线，未找到可用缓存', 'warn');
    return;
  }

  let result = '';
  let provider = 'demo';
  if (settings.translationProvider === 'openai' && api.translateWithProvider) {
    const response = await api.translateWithProvider({ endpoint: settings.translationEndpoint, apiKey: settings.translationApiKey, model: settings.translationModel, text: sourceSnapshot, source, target }).catch?.(() => null);
    if (response?.ok) { result = response.result; provider = 'online'; }
    else if (response?.error) toast(`真实翻译服务失败，已回退演示结果：${response.error}`, 'warn');
  }
  if (!result) result = DEMO_RESULT[targetSnapshot] || DEMO_RESULT.en;
  if (requestId !== translationRequestId) return;
  writeCachedTranslation(sourceSnapshot, source, targetSnapshot, result);
  output.textContent = result;
  output.classList.add('has-result');
  addTranslationHistory({ text: sourceSnapshot, source, target: targetSnapshot, result, provider });
  if (sourceSnapshot === $('#sourceText').value.trim()) toast(`已翻译为${LANG_NAMES[targetSnapshot]}${provider === 'online' ? '' : '（演示结果）'}`, 'success');
}

function swapLanguages() {
  const source = $('#sourceLang');
  const target = $('#targetLang');
  const srcVal = source.value === 'auto' ? 'zh' : source.value;
  source.value = target.value;
  target.value = srcVal;
  toast('已交换源语言与目标语言');
}

async function copyResult() {
  const text = $('#outputText').textContent.trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast('译文已复制到剪贴板', 'success');
  } catch {
    toast('复制失败，请手动选择文本', 'warn');
  }
}

/* ---------------------------- 应用中心 ---------------------------- */

const GLYPHS = {
  engine: '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 2.6v3M12 18.4v3M2.6 12h3M18.4 12h3M5 5l2 2M19 19l-2-2M19 5l-2 2M5 19l2-2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  doc: '<svg viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M14 3v4h4M9 12h6M9 16h6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  voice: '<svg viewBox="0 0 24 24"><path d="M12 3.5a2.6 2.6 0 0 1 2.6 2.6v5.4a2.6 2.6 0 0 1-5.2 0V6.1A2.6 2.6 0 0 1 12 3.5Z" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M6.5 11.5a5.5 5.5 0 0 0 11 0M12 17v3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  book: '<svg viewBox="0 0 24 24"><path d="M4 5.5A2 2 0 0 1 6 3.5h5v17H6a2 2 0 0 0-2 2z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M20 5.5a2 2 0 0 0-2-2h-5v17h5a2 2 0 0 1 2 2z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  scan: '<svg viewBox="0 0 24 24"><path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M7 12h10" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
  globe: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.4" fill="none" stroke="currentColor" stroke-width="1.6"/><ellipse cx="12" cy="12" rx="3.6" ry="8.4" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M3.8 12h16.4M5.4 8h13.2M5.4 16h13.2" fill="none" stroke="currentColor" stroke-width="1.1"/></svg>',
  code: '<svg viewBox="0 0 24 24"><path d="m8.5 8-4 4 4 4M15.5 8l4 4-4 4M13.5 5l-3 14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  film: '<svg viewBox="0 0 24 24"><rect x="3.5" y="5" width="17" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 5v14M16 5v14M3.5 12h17" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.8"/></svg>',
  whatsapp: '<svg viewBox="0 0 24 24"><path d="M20.4 11.4a8.4 8.4 0 0 1-12.3 7.4L4 20l1.2-3.9a8.4 8.4 0 1 1 15.2-4.7Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M8.5 8.6c.2-.4.4-.4.7-.4h.5c.2 0 .4.1.5.4l.6 1.4c.1.2.1.4-.1.6l-.5.6c.5 1 1.3 1.7 2.4 2.2l.6-.6c.2-.2.4-.2.6-.1l1.4.7c.2.1.3.3.2.6-.2.7-.7 1.1-1.3 1.2-2.8.1-5.9-2.9-6.2-5.8-.1-.3.2-.6.6-.8Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  signal: '<svg viewBox="0 0 24 24"><path d="M12 3.4a8.6 8.6 0 0 0-6.8 13.9L4 20.5l3.8-1.2A8.6 8.6 0 1 0 12 3.4Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M8.5 12h.1M12 12h.1M15.5 12h.1" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  telegram: '<svg viewBox="0 0 24 24"><path d="m21 4-3.1 16.2c-.2 1.1-.8 1.3-1.6.8l-4.6-3.4-2.2 2.1c-.2.2-.4.4-.8.4l.3-4.7 8.5-7.7c.4-.4-.1-.6-.6-.2L6.4 14.2l-4.5-1.4c-1-.3-1-1 .2-1.5L19.7 4c.8-.3 1.5.2 1.3 1.4Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>'
};

const APPS = [
  {
    id: 'whatsapp', name: 'WhatsApp', url: 'https://web.whatsapp.com/', version: 'v2.26', category: 'communication',
    desc: '连接 WhatsApp 桌面端，集中处理消息、文件与跨语言沟通。', descEn: 'Connect WhatsApp for messages, files and multilingual communication.',
    tags: ['通讯', '消息'], rating: 4.8, size: '118 MB', glyph: 'whatsapp'
  },
  {
    id: 'signal', name: 'Signal', version: 'v7.4', category: 'communication',
    desc: '安装并启动官方 Signal Desktop，由官方窗口显示真实二维码完成设备配对。', descEn: 'Install Signal Desktop and pair your device with its official QR code.',
    tags: ['隐私', '安全'], rating: 4.8, size: '96 MB', glyph: 'signal'
  },
  {
    id: 'telegram', name: 'Telegram', url: 'https://web.telegram.org/', version: 'v5.10', category: 'communication',
    desc: '快速连接 Telegram，管理频道、群组与多设备消息内容。', descEn: 'Connect Telegram to manage channels, groups and multi-device messages.',
    tags: ['频道', '群组'], rating: 4.7, size: '104 MB', glyph: 'telegram'
  }
];

const APP_TAB_META_KEY = 'cloudtranslate.embedded-tabs.v1';
const APP_ACTIVE_TAB_KEY = 'cloudtranslate.embedded-active-tab.v1';
// v1.0.50：取消休眠预算，所有已打开账号常驻后台实时收消息。
let contextTabId = null;
let embeddedUsageClock = 0;
let appQuery = '';
const openingApps = new Set();
const embeddedTabs = new Map();
const embeddedViews = new Map();
let activeEmbeddedTab = null;
const reconnectTimers = new Map();
const signalRestartTimers = new Map();
const reconnectAttempts = new Map();
const whatsappRecoveryTimers = new Map();
const whatsappQrPollTimers = new Map();
const webviewCrashHistory = new Map();
const WEBVIEW_CRASH_WINDOW_MS = 5 * 60 * 1000;
const WEBVIEW_CRASH_LIMIT = 3;
const RETRYABLE_WEBVIEW_ERRORS = new Set([-106, -105, -21, -101, -118, -7]);
const NETWORK_STATE_LABELS = { online: '在线', connecting: '连接中', retrying: '重连中', offline: '离线', error: '失败' };

function appCardHtml(app) {
  const tagHtml = app.tags.map((t) => `<span class="tag tag-muted">${t}</span>`).join('');
  const english = settings.language === 'en-US';
  return `
    <article class="app-card" data-id="${app.id}">
      <div class="app-card-top">
        <div class="app-icon">${GLYPHS[app.glyph] || GLYPHS.engine}</div>
        <div class="app-title"><strong>${app.name}</strong><span class="mono-label">${app.version} · 通讯应用</span></div>
      </div>
      <p class="app-desc">${english ? app.descEn : app.desc}</p>
      <div class="app-tags">${tagHtml}</div>
      <div class="app-foot"><span class="app-stat">★ ${app.rating} · ${app.size}</span><button class="btn btn-primary btn-sm" data-action="open">${english ? (app.id === 'signal' ? 'Install & open' : 'Open') : (app.id === 'signal' ? '安装并打开' : '打开')}</button></div>
    </article>`;
}

function renderApps() {
  const q = appQuery.trim().toLowerCase();
  const list = APPS.filter((app) => !q || app.name.toLowerCase().includes(q) || app.desc.toLowerCase().includes(q) || app.tags.some((t) => t.toLowerCase().includes(q)));
  $('#appGrid').innerHTML = list.map(appCardHtml).join('');
  $('#appEmpty').hidden = list.length > 0;
}

function loadEmbeddedMeta() {
  try { return JSON.parse(localStorage.getItem(APP_TAB_META_KEY) || '{}'); } catch { return {}; }
}
function saveEmbeddedMeta() {
  try {
    localStorage.setItem(APP_TAB_META_KEY, JSON.stringify(Object.fromEntries(Array.from(embeddedTabs.values()).map((tab, index) => [tab.id, { name: tab.name, url: tab.url, customName: tab.customName, order: index, createdAt: tab.createdAt, theme: tab.theme, accent: tab.accent, lastUsedAt: tab.lastUsedAt || 0, native: Boolean(tab.native), appId: tab.appId || '', translation: tab.translation || DEFAULT_EMBEDDED_TRANSLATION }]))));
    if (activeEmbeddedTab && embeddedTabs.has(activeEmbeddedTab)) localStorage.setItem(APP_ACTIVE_TAB_KEY, activeEmbeddedTab);
    else localStorage.removeItem(APP_ACTIVE_TAB_KEY);
  } catch { /* ignore */ }
}
function restoreEmbeddedMeta() {
  const saved = loadEmbeddedMeta();
  let migrated = false;
  Object.entries(saved || {}).forEach(([id, item], index) => {
    if (!item || typeof item !== 'object' || !/^[a-z0-9][a-z0-9-]{2,96}$/i.test(id)) { migrated = true; return; }
    const savedUrl = String(item.url || '');
    const savedName = String(item.name || '');
    let appId = String(item.appId || '');
    if (!appId) appId = /web\.whatsapp\.com/i.test(savedUrl) || savedName === 'WhatsApp' ? 'whatsapp' : /signal/i.test(savedUrl) || savedName === 'Signal' ? 'signal' : /web\.telegram\.org/i.test(savedUrl) ? 'telegram' : '';
    let native = false; let name = savedName; let url = savedUrl;
    if (appId === 'signal') { native = true; name = 'Signal'; url = 'native://signal'; if (!item.native) migrated = true; }
    else if (appId === 'whatsapp') {
      // v1.0.45 的 WhatsApp Desktop 挂载标签迁移回应用内 WhatsApp Web，并保留该标签的独立分区。
      name = 'WhatsApp'; url = /^https:\/\/web\.whatsapp\.com(\/|$)/i.test(savedUrl) ? savedUrl : 'https://web.whatsapp.com/'; if (item.native || url !== savedUrl) migrated = true;
    } else if (/^https:\/\/web\.telegram\.org(\/|$)/i.test(savedUrl)) { name = savedName || 'Telegram'; }
    else if (/^https:\/\//i.test(savedUrl)) { appId = appId || 'generic'; name = savedName || (() => { try { return new URL(savedUrl).hostname; } catch { return '网页应用'; } })(); }
    else { migrated = true; return; } // 没有有效地址的旧版坏标签直接丢弃，避免恢复成空白窗口。
    embeddedTabs.set(id, { id, name, appId, native, url, customName: item.customName || name, order: Number.isFinite(item.order) ? item.order : index, createdAt: Number(item.createdAt) || Date.now() + index, theme: item.theme || 'dark', accent: item.accent || 'cyber', lastUsedAt: Number(item.lastUsedAt) || 0, networkState: 'connecting', nativeState: native ? 'idle' : '', translation: migrateTranslation(item.translation) });
  });
  let savedActive = '';
  try { savedActive = String(localStorage.getItem(APP_ACTIVE_TAB_KEY) || ''); } catch { /* ignore */ }
  const fallback = sortedEmbeddedTabs()[0];
  activeEmbeddedTab = embeddedTabs.has(savedActive) ? savedActive : (fallback?.id || null);
  if (activeEmbeddedTab !== savedActive && activeEmbeddedTab) {
    try { localStorage.setItem(APP_ACTIVE_TAB_KEY, activeEmbeddedTab); } catch { /* ignore */ }
  }
  if (migrated) saveEmbeddedMeta();
}
function sortedEmbeddedTabs() { return Array.from(embeddedTabs.values()).sort((a, b) => (a.order - b.order) || (a.createdAt - b.createdAt)); }
function renderEmbeddedTabs() {
  const tabs = $('#embeddedTabs');
  const add = $('#embeddedAdd');
  tabs.querySelectorAll('.embedded-tab').forEach((node) => node.remove());
  visibleEmbeddedTabs(sortedEmbeddedTabs()).forEach((tab) => {
    const button = document.createElement('button');
    button.className = `embedded-tab ${tab.id === activeEmbeddedTab ? 'is-active' : ''} ${tab.suspended ? 'is-suspended' : ''}`;
    button.dataset.tabId = tab.id;
    button.draggable = true;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(tab.id === activeEmbeddedTab));
    // 尚未加载或因内存预算休眠的网页标签没有 WebView，显示“休眠”，点击后立即恢复，避免误显示为“连接中”。
    const state = tab.networkState || 'connecting';
    button.title = `${tab.customName || tab.name} · ${NETWORK_STATE_LABELS[state] || '未知'}`;
    button.innerHTML = `<s class="tab-app tab-app-${tabAppId(tab)}" aria-hidden="true">${(CT_APP_NAMES[tabAppId(tab)] || tab.name || '?').slice(0, 1)}</s><span>${ctEscape(tab.customName || tab.name)}</span>${tab.unread ? `<em class="tab-unread" title="${tab.unread} 条未读">${tab.unread > 99 ? '99+' : tab.unread}</em>` : ''}<b class="tab-network-state ${state}" title="${NETWORK_STATE_LABELS[state] || '未知'}">${NETWORK_STATE_LABELS[state] || '未知'}</b><i data-tab-close="${tab.id}" title="关闭标签">×</i>`;
    tabs.insertBefore(button, $('#embeddedMore') || add);
  });
  renderAppRail();
  if (typeof fitEmbeddedTabs === 'function') fitEmbeddedTabs();
  if (typeof updateEmbeddedToolbarReservation === 'function') updateEmbeddedToolbarReservation();
}

function clearReconnect(id) {
  const timer = reconnectTimers.get(id);
  if (timer) clearTimeout(timer);
  reconnectTimers.delete(id);
  reconnectAttempts.delete(id);
}
function clearWhatsAppRecovery(id) {
  const timer = whatsappRecoveryTimers.get(id);
  if (timer) clearTimeout(timer);
  whatsappRecoveryTimers.delete(id);
  const poller = whatsappQrPollTimers.get(id);
  if (poller) clearInterval(poller);
  whatsappQrPollTimers.delete(id);
}
const WHATSAPP_QR_WAIT_MS = 120000;
// 只读取页面状态；当二维码过期且当前标签可见时，点击 WhatsApp 官方的“重新加载二维码”按钮。
function whatsappProbeScript(allowRefresh) {
  return `(() => {
    const visible = (node) => { if (!node) return false; const rect = node.getBoundingClientRect(); const style = getComputedStyle(node); return rect.width >= 120 && rect.height >= 120 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0; };
    const loggedIn = Boolean(document.querySelector('#pane-side, [data-testid="chat-list"], div[aria-label="Chat list"], div[aria-label="聊天列表"], div[aria-label="对话列表"]'));
    const refHost = document.querySelector('[data-ref]');
    const canvas = (refHost && refHost.querySelector('canvas')) || document.querySelector('canvas[aria-label*="QR" i], canvas[aria-label*="二维码"], canvas[aria-label*="扫描"]');
    const qr = Boolean(canvas && visible(canvas) && canvas.width >= 120 && canvas.height >= 120);
    let refresh = null;
    if (!loggedIn && !qr) {
      refresh = (refHost && refHost.querySelector('button, [role="button"]')) || (document.querySelector('[data-icon*="refresh"]') && document.querySelector('[data-icon*="refresh"]').closest('button, [role="button"]')) || Array.from(document.querySelectorAll('button, [role="button"]')).find((node) => /reload qr|click to reload|重新加载二维码|重新載入|刷新二维码|點擊.*QR|点击.*二维码/i.test((node.innerText || '') + ' ' + (node.getAttribute('aria-label') || ''))) || null;
    }
    const clicked = Boolean(${allowRefresh ? 'true' : 'false'} && refresh && (refresh.click(), true));
    return { loggedIn, qr, expired: Boolean(refresh), clicked, ref: refHost ? String(refHost.getAttribute('data-ref') || '').slice(0, 48) : '', title: document.title || '', readyState: document.readyState, text: (document.body?.innerText || '').replace(/\\s+/g, ' ').slice(0, 220) };
  })()`;
}
async function whatsappQrStatus(view, allowRefresh = false) {
  if (!view?.executeJavaScript) return null;
  try { return await view.executeJavaScript(whatsappProbeScript(allowRefresh), false); } catch { return null; }
}
async function whatsappQrReady(view) {
  const status = await whatsappQrStatus(view);
  return Boolean(status?.qr || status?.loggedIn);
}
function scheduleWhatsAppQrRecovery(tab, view) {
  clearWhatsAppRecovery(tab.id);
  const startedAt = Date.now();
  let busy = false;
  whatsappQrPollTimers.set(tab.id, setInterval(async () => {
    if (busy) return;
    if (embeddedViews.get(tab.id) !== view || !embeddedTabs.has(tab.id)) { clearWhatsAppRecovery(tab.id); return; }
    busy = true;
    try {
      const status = await whatsappQrStatus(view, tab.id === activeEmbeddedTab && !document.hidden);
      if (!status) return;
      tab.whatsappDiagnostics = { ...status, capturedAt: new Date().toISOString() };
      if (status.loggedIn) { tab.whatsappReloads = 0; tab.whatsappQrSeen = true; if (tab.networkState !== 'online') setTabNetworkState(tab.id, 'online'); clearWhatsAppRecovery(tab.id); return; }
      if (status.qr) { tab.whatsappReloads = 0; tab.whatsappQrSeen = true; if (tab.networkState !== 'online') setTabNetworkState(tab.id, 'online'); return; }
      if (status.clicked) { setTabNetworkState(tab.id, 'online'); return; }
      // 首次下载 WhatsApp Web 资源在慢网络下可能超过 1 分钟：耐心等待，期间绝不清缓存或重建页面。
      if (!tab.whatsappQrSeen && Date.now() - startedAt > WHATSAPP_QR_WAIT_MS) {
        if ((tab.whatsappReloads || 0) < 1) {
          tab.whatsappReloads = (tab.whatsappReloads || 0) + 1;
          clearWhatsAppRecovery(tab.id);
          setTabNetworkState(tab.id, 'connecting');
          toast('WhatsApp 二维码等待时间较长，正在保留缓存重新加载页面…', 'warn');
          view.reload?.();
        } else {
          clearWhatsAppRecovery(tab.id);
          setTabNetworkState(tab.id, 'error');
        }
      }
    } finally { busy = false; }
  }, 2500));
}
function updateEmbeddedNetworkBanner() {
  const banner = $('#embeddedNetworkBanner');
  const tab = activeEmbeddedTab ? embeddedTabs.get(activeEmbeddedTab) : null;
  if (!banner || !tab) { if (banner) banner.hidden = true; return; }
  const state = tab.networkState || (tab.suspended ? 'offline' : 'connecting');
  const browserOffline = navigator.onLine === false;
  const effectiveState = browserOffline && state === 'online' ? 'offline' : state;
  const nativeMessages = {
    online: 'Signal 已嵌入当前标签',
    connecting: tab.nativeState === 'installing' ? (tab.nativeMessage || '正在安装官方 Signal Desktop…') : '正在启动官方 Signal Desktop 并嵌入当前标签…',
    retrying: '正在重新连接 Signal Desktop…',
    offline: 'Signal Desktop 已退出，点击“立即重试”重新启动（登录状态保留）',
    error: tab.nativeMessage || 'Signal Desktop 未能嵌入，请点击“立即重试”'
  };
  const messages = tab.native ? nativeMessages : {
    online: '网络已连接，应用运行正常',
    connecting: '正在连接应用…',
    retrying: `网络波动，${tab.customName || tab.name} 将自动重连（第 ${reconnectAttempts.get(tab.id) || 1}/5 次）`,
    offline: '当前网络已断开，网络恢复后将自动重连',
    error: tab.name === 'WhatsApp' ? 'WhatsApp 二维码长时间未出现，请检查网络或代理后点击“立即重试”（将修复页面缓存，保留登录数据）' : '应用连接失败，已暂停自动重试，可手动重连'
  };
  banner.dataset.state = effectiveState;
  $('#embeddedNetworkDot').className = `network-status-dot ${effectiveState}`;
  $('#embeddedNetworkMessage').textContent = messages[effectiveState] || messages.connecting;
  $('#embeddedNetworkRetry').hidden = effectiveState === 'online' || effectiveState === 'connecting';
  const fallback = $('#embeddedDesktopFallback');
  if (fallback) fallback.hidden = true;
  banner.hidden = effectiveState === 'online';
}
function setTabNetworkState(id, state) {
  const tab = embeddedTabs.get(id);
  if (!tab) return;
  tab.networkState = state;
  renderEmbeddedTabs();
  if (id === activeEmbeddedTab) updateEmbeddedNetworkBanner();
}
function restoreEmbeddedWorkspace() {
  if (isAuthLocked() || !activeEmbeddedTab || !embeddedTabs.has(activeEmbeddedTab)) return;
  const panel = $('#embeddedAppPanel');
  if (!panel) return;
  activateEmbeddedTab(activeEmbeddedTab);
  // 当前标签立即显示，其余标签由后台预热队列错峰创建并持续在线。
  scheduleEmbeddedWarmup(120);
}
function scheduleReconnect(id) {
  const tab = embeddedTabs.get(id);
  const view = embeddedViews.get(id);
  if (!tab || !view) return;
  if (navigator.onLine === false) { setTabNetworkState(id, 'offline'); return; }
  const attempts = reconnectAttempts.get(id) || 0;
  if (attempts >= 5) { setTabNetworkState(id, 'error'); return; }
  clearTimeout(reconnectTimers.get(id));
  const delay = Math.min(15000, 1000 * (2 ** attempts));
  reconnectAttempts.set(id, attempts + 1);
  setTabNetworkState(id, 'retrying');
  reconnectTimers.set(id, setTimeout(() => {
    const currentView = embeddedViews.get(id);
    if (!currentView) return;
    setTabNetworkState(id, 'connecting');
    currentView.reload?.();
  }, delay));
}
function reconnectEmbeddedTab(id, immediate = false) {
  const tab = embeddedTabs.get(id);
  const view = embeddedViews.get(id);
  if (!tab || !view) return;
  if (immediate) { tab.crashGuardOpen = false; webviewCrashHistory.delete(id); }
  clearReconnect(id);
  if (navigator.onLine === false) { setTabNetworkState(id, 'offline'); return; }
  setTabNetworkState(id, 'connecting');
  if (immediate) view.reload?.(); else scheduleReconnect(id);
}
function reconnectEmbeddedTabs() {
  embeddedTabs.forEach((tab) => {
    if (['offline', 'retrying', 'error'].includes(tab.networkState) && embeddedViews.has(tab.id)) reconnectEmbeddedTab(tab.id, true);
  });
}
function bindEmbeddedNetworkEvents(tab, view) {
  view.addEventListener('did-start-loading', () => setTabNetworkState(tab.id, 'connecting'));
  view.addEventListener('did-finish-load', () => {
    if (tab.name !== 'WhatsApp') return;
    if (tab.id === activeEmbeddedTab && !tab.whatsappQrSeen) toast('WhatsApp 页面已加载，正在生成官方二维码…', 'success');
    scheduleWhatsAppQrRecovery(tab, view);
  });
  view.addEventListener('did-stop-loading', () => {
    clearReconnect(tab.id);
    setTabNetworkState(tab.id, 'online');
  });
  view.addEventListener('did-fail-load', (event) => {
    clearWhatsAppRecovery(tab.id);
    if (event.errorCode === -3 || event.isMainFrame === false) return;
    if (RETRYABLE_WEBVIEW_ERRORS.has(event.errorCode)) {
      if (navigator.onLine === false) setTabNetworkState(tab.id, 'offline');
      else scheduleReconnect(tab.id);
    } else {
      setTabNetworkState(tab.id, 'error');
    }
  });
  view.addEventListener('render-process-gone', (event) => {
    clearReconnect(tab.id);
    if (embeddedViews.get(tab.id) === view) {
      embeddedViews.delete(tab.id);
      view.remove();
    }
    const now = Date.now();
    const crashes = (webviewCrashHistory.get(tab.id) || []).filter((time) => now - time < WEBVIEW_CRASH_WINDOW_MS);
    crashes.push(now); webviewCrashHistory.set(tab.id, crashes);
    tab.suspended = true;
    tab.crashGuardOpen = crashes.length >= WEBVIEW_CRASH_LIMIT;
    if (tab.crashGuardOpen) {
      setTabNetworkState(tab.id, 'error');
      toast(`${tab.customName || tab.name} 连续异常退出，已暂停自动恢复，请手动重连`, 'warn');
      return;
    }
    setTabNetworkState(tab.id, 'retrying');
    // 当前账号和后台账号都会自动重建，保证后台账号也不会因进程退出而漏收消息。
    setTimeout(() => rebuildEmbeddedTabInBackground(tab.id), activeEmbeddedTab === tab.id ? 1000 : 1500);
    toast(`${tab.customName || tab.name} 页面进程已恢复`, 'warn');
    if (event?.reason === 'crashed') toast('应用页面异常退出，正在重新加载', 'warn');
  });
}

function getActiveEmbeddedView() { return activeEmbeddedTab ? embeddedViews.get(activeEmbeddedTab) : null; }
function setEmbeddedBackgroundPolicy(view, throttled) {
  if (!view || view.tagName !== 'WEBVIEW') return;
  // 通讯应用需要后台维持 WebSocket、二维码轮换和消息通知，统一关闭后台节流（throttled 仅记录可见状态）。
  view.dataset.backgroundThrottled = String(Boolean(throttled));
  try {
    const webContentsId = view.getWebContentsId?.();
    if (webContentsId && api.setWebViewBackgroundThrottling) Promise.resolve(api.setWebViewBackgroundThrottling(webContentsId, false)).catch(() => {});
  } catch {
    // guest WebContents 还未就绪时，等 dom-ready 再应用策略。
  }
}
const NATIVE_OVERLAY_SELECTOR = '#authGate:not([hidden]), #updateOverlay:not([hidden]), #releaseOverlay:not([hidden]), #renameOverlay:not([hidden]), #confirmOverlay:not([hidden]), #embeddedTabMenu:not([hidden]), #embeddedPicker:not([hidden]), #embeddedSwitcher:not([hidden])';
let nativeSyncFrame = 0;
function escapeText(value) { return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]); }
const nativeLastBounds = new Map();
function nativeHostPlacement(tab, host) {
  const panel = $('#embeddedAppPanel');
  const rect = host.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  const measurable = host.isConnected && rect.width >= 40 && rect.height >= 40;
  const visible = Boolean(tab.id === activeEmbeddedTab && panel && !panel.hidden && !panel.classList.contains('app-center-mode') && !host.hidden && measurable && !document.querySelector(NATIVE_OVERLAY_SELECTOR) && document.visibilityState !== 'hidden');
  // 渲染器使用 CSS 像素，Windows 子窗口使用物理像素：按 devicePixelRatio 换算，保证高 DPI 下完全贴合。
  let bounds = { x: Math.round(rect.left * ratio), y: Math.round(rect.top * ratio), width: Math.round(rect.width * ratio), height: Math.round(rect.height * ratio) };
  // 后台标签的宿主尺寸为 0：沿用上一次有效尺寸，切回标签时 Signal 无需重新排版，画面不闪烁。
  if (measurable) nativeLastBounds.set(tab.id, bounds);
  else if (nativeLastBounds.has(tab.id)) bounds = nativeLastBounds.get(tab.id);
  else {
    const panelRect = panel?.getBoundingClientRect();
    if (panelRect && panelRect.width >= 40 && panelRect.height >= 40) bounds = { x: Math.round(panelRect.left * ratio), y: Math.round(panelRect.top * ratio), width: Math.round(panelRect.width * ratio), height: Math.round(panelRect.height * ratio) };
  }
  return { tabId: tab.id, visible, bounds };
}
function syncNativeTab(tab) {
  const host = embeddedViews.get(tab?.id);
  if (!tab?.native || !host || !api.placeSignalAccount) return;
  if (!['starting', 'embedded'].includes(tab.nativeState)) return;
  Promise.resolve(api.placeSignalAccount(nativeHostPlacement(tab, host))).catch(() => null);
}
function syncAllNativeTabsNow() {
  embeddedTabs.forEach((tab) => { if (tab.native && embeddedViews.has(tab.id)) syncNativeTab(tab); });
}
function scheduleNativeSync() {
  if (nativeSyncFrame) return;
  nativeSyncFrame = requestAnimationFrame(() => { nativeSyncFrame = 0; syncAllNativeTabsNow(); });
  // 窗口最小化时 requestAnimationFrame 会暂停，使用定时器兜底。
  setTimeout(() => { if (nativeSyncFrame) { cancelAnimationFrame(nativeSyncFrame); nativeSyncFrame = 0; syncAllNativeTabsNow(); } }, 120);
}
function renderNativeHostStatus(tab) {
  const host = embeddedViews.get(tab?.id);
  if (!tab?.native || !host) return;
  const state = tab.nativeState || 'starting';
  host.dataset.nativeState = state;
  host.dataset.nativeReady = String(state === 'embedded');
  if (state === 'embedded') {
    // 原生 Signal 窗口已经覆盖在标签区域上。清空占位页，避免原生窗口重建的瞬间
    // 露出整页“Signal 已嵌入”大字，让用户误以为登录状态丢了。
    host.innerHTML = '';
    host.style.background = 'transparent';
    return;
  }
  host.style.background = '';
  const label = escapeText(tab.customName || tab.name);
  const copy = {
    idle: ['正在准备 Signal', `正在为“${label}”准备独立的 Signal 账号空间…`],
    starting: ['正在启动官方 Signal Desktop', `“${label}”使用独立账号目录启动，窗口就绪后会直接嵌入到这里。首次使用将显示 Signal 官方“链接设备”二维码。`],
    embedded: ['Signal 已嵌入', `“${label}”正在当前标签中运行。`],
    'not-installed': ['尚未安装官方 Signal Desktop', '点击下方按钮，通过 Windows 官方软件源安装 Signal Desktop；安装完成后会自动在此标签中打开扫码登录界面。'],
    installing: ['正在安装官方 Signal Desktop', escapeText(tab.nativeMessage || '正在通过 Windows 官方软件源下载并安装…')],
    exited: ['Signal Desktop 已退出', '该账号的数据仍保存在本标签中，点击“重新启动 Signal”即可恢复，无需重新扫码。'],
    error: ['Signal 嵌入失败', escapeText(tab.nativeMessage || '请点击“重新启动 Signal”重试。')],
    unsupported: ['当前系统不支持', 'Signal 官方桌面端嵌入仅支持 Windows 安装版。']
  }[state] || ['正在启动官方 Signal Desktop', ''];
  const busy = ['idle', 'starting', 'installing'].includes(state);
  const actions = state === 'not-installed' ? '<button class="btn btn-primary btn-sm" type="button" data-native-action="install">安装并打开 Signal</button>'
    : ['exited', 'error'].includes(state) ? '<button class="btn btn-primary btn-sm" type="button" data-native-action="restart">重新启动 Signal</button>' : '';
  host.dataset.nativeState = state;
  host.dataset.nativeReady = String(state === 'embedded');
  host.innerHTML = `<div class="native-app-status">${busy ? '<span class="native-app-spinner" aria-hidden="true"></span>' : '<span class="native-app-mark" aria-hidden="true">S</span>'}<strong>${copy[0]}</strong><p>${copy[1]}</p>${actions ? `<div class="native-app-actions">${actions}</div>` : ''}<small>扫码路径：手机 Signal → 设置 → 已链接的设备 → 链接新设备</small></div>`;
}
function applyNativeState(tab, state, message = '') {
  if (!tab) return;
  if (state === 'starting' || state === 'embedded') { clearTimeout(signalRestartTimers.get(tab.id)); signalRestartTimers.delete(tab.id); }
  tab.nativeState = state;
  tab.nativeMessage = message || '';
  tab.networkState = state === 'embedded' ? 'online' : ['exited'].includes(state) ? 'offline' : ['error', 'not-installed', 'unsupported'].includes(state) ? 'error' : 'connecting';
  renderNativeHostStatus(tab);
  renderEmbeddedTabs();
  if (tab.id === activeEmbeddedTab) updateEmbeddedNetworkBanner();
  scheduleNativeSync();
  if (['exited', 'error'].includes(state) && !isAuthLocked() && embeddedViews.has(tab.id) && !signalRestartTimers.has(tab.id)) {
    // Signal Desktop 更新、崩溃或窗口句柄失效时自动恢复；账号目录不变，不要求重新扫码。
    const delay = state === 'exited' ? 1200 : 2500;
    signalRestartTimers.set(tab.id, setTimeout(() => {
      signalRestartTimers.delete(tab.id);
      if (embeddedTabs.has(tab.id) && embeddedViews.has(tab.id) && ['exited', 'error'].includes(tab.nativeState)) startSignalTab(tab);
    }, delay));
  }
}
async function startSignalTab(tab) {
  const host = embeddedViews.get(tab?.id);
  if (!tab?.native || !host) return;
  if (!api.openSignalAccount) { applyNativeState(tab, 'unsupported'); return; }
  if (typeof pushChatConfig === 'function') pushChatConfig(tab);
  applyNativeState(tab, 'starting');
  const result = await Promise.resolve(api.openSignalAccount(nativeHostPlacement(tab, host))).catch((error) => ({ ok: false, error: error?.message }));
  if (!embeddedTabs.has(tab.id)) return;
  if (result?.ok) { if (result.state === 'embedded') applyNativeState(tab, 'embedded'); else scheduleNativeSync(); return; }
  if (result?.unsupported) { applyNativeState(tab, 'unsupported', result.error); return; }
  if (result?.notInstalled) {
    applyNativeState(tab, 'not-installed');
    if (tab.autoInstall) { tab.autoInstall = false; await installSignalForTab(tab); }
    return;
  }
  applyNativeState(tab, 'error', result?.error || 'Signal Desktop 启动失败');
}
let signalInstallTask = null;
async function installSignalForTab(tab) {
  if (!tab) return;
  applyNativeState(tab, 'installing', '正在连接 Windows 官方软件源…');
  if (!signalInstallTask) signalInstallTask = Promise.resolve(api.installCommunication?.('signal')).finally(() => { signalInstallTask = null; });
  const installed = await signalInstallTask.catch((error) => ({ ok: false, error: error?.message }));
  if (!embeddedTabs.has(tab.id)) return;
  if (!installed?.ok) {
    const detail = installed?.detail ? `（${installed.detail.replace(/\s+/g, ' ').slice(-160)}）` : '';
    applyNativeState(tab, 'not-installed');
    toast(`Signal 安装失败：${installed?.error || '请确认 Windows 已启用 winget / Microsoft Store'}${detail}`, 'warn');
    if (installed?.officialPage) await api.openExternal?.(installed.officialPage).catch?.(() => null);
    return;
  }
  toast('官方 Signal Desktop 已安装，正在嵌入扫码登录界面…', 'success');
  embeddedTabs.forEach((item) => { if (item.native && item.nativeState === 'not-installed' && embeddedViews.has(item.id)) startSignalTab(item); });
  if (tab.nativeState !== 'starting' && tab.nativeState !== 'embedded') await startSignalTab(tab);
}
function handleNativeState(payload = {}) {
  const tab = embeddedTabs.get(payload.tabId);
  if (!tab?.native) return;
  if (payload.translationNotice) { if (tab.id === activeEmbeddedTab) toast(payload.translationNotice, 'warn'); return; }
  if (payload.state === 'embedded' && tab.nativeState !== 'embedded' && tab.id === activeEmbeddedTab) toast(`${tab.customName || tab.name} 已嵌入当前标签`, 'success');
  applyNativeState(tab, payload.state, payload.message || '');
}
function observeNativeHost(tab, host) {
  if (!tab?.native || !host || typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(() => scheduleNativeSync());
  observer.observe(host);
  host._nativeResizeObserver = observer;
}
function bindNativeHostSync() {
  const observer = new MutationObserver(() => syncAllNativeTabsNow());
  ['authGate', 'updateOverlay', 'releaseOverlay', 'renameOverlay', 'confirmOverlay', 'embeddedTabMenu', 'embeddedPicker', 'embeddedSwitcher', 'embeddedAppPanel', 'embeddedNetworkBanner'].forEach((id) => {
    const element = document.getElementById(id);
    if (element) observer.observe(element, { attributes: true, attributeFilter: ['hidden', 'class'] });
  });
  window.addEventListener('resize', scheduleNativeSync);
  document.addEventListener('visibilitychange', scheduleNativeSync);
  setInterval(() => { for (const tab of embeddedTabs.values()) { if (tab.native && embeddedViews.has(tab.id)) { scheduleNativeSync(); break; } } }, 1000);
  api.onNativeState?.(handleNativeState);
  api.onInstallProgress?.((progress) => {
    if (progress?.appId !== 'signal') return;
    embeddedTabs.forEach((tab) => { if (tab.native && tab.nativeState === 'installing') { tab.nativeMessage = `${progress.message || '正在安装'}${Number.isFinite(progress.percent) ? ` · ${progress.percent}%` : ''}`; renderNativeHostStatus(tab); if (tab.id === activeEmbeddedTab) updateEmbeddedNetworkBanner(); } });
  });
}
function createEmbeddedView(tab) {
  if (tab.native) {
    const host = document.createElement('div');
    host.id = `embeddedView-${tab.id}`;
    host.className = 'native-app-host';
    host.dataset.nativeAppId = tab.appId || 'signal';
    host.addEventListener('click', (event) => {
      const action = event.target.closest('[data-native-action]')?.dataset.nativeAction;
      if (action === 'install') installSignalForTab(tab);
      else if (action === 'restart') startSignalTab(tab);
    });
    $('#embeddedViewHost').appendChild(host);
    embeddedViews.set(tab.id, host); tab.suspended = false; tab.networkState = 'connecting';
    if (!['installing'].includes(tab.nativeState)) tab.nativeState = 'idle';
    renderNativeHostStatus(tab);
    observeNativeHost(tab, host);
    requestAnimationFrame(() => startSignalTab(tab));
    return host;
  }
  const view = document.createElement('webview');
  view.id = `embeddedView-${tab.id}`;
  // 每个标签使用独立持久化分区，WhatsApp/Telegram 可同时登录多个账号且互不影响。
  // 不设置 useragent/httpreferrer：主进程统一使用与内置 Chromium 版本一致的标准 Chrome 标识，避免 WhatsApp 拒绝或卡住二维码。
  view.setAttribute('partition', `persist:cloudtranslate-tab-${tab.id}`);
  view.setAttribute('allowpopups', '');
  view.setAttribute('src', tab.url);
  view.addEventListener('dom-ready', () => setEmbeddedBackgroundPolicy(view, tab.id !== activeEmbeddedTab));
  bindEmbeddedNetworkEvents(tab, view);
  attachChatBridge(tab, view);
  view.addEventListener('did-navigate', (event) => { if (event.url) { tab.url = event.url; saveEmbeddedMeta(); } });
  view.addEventListener('did-navigate-in-page', (event) => { if (event.url) { tab.url = event.url; saveEmbeddedMeta(); } });
  view.addEventListener('did-fail-load', (event) => { if (event.errorCode !== -3 && event.isMainFrame !== false) toast(`${tab.customName || tab.name} 页面加载失败（${event.errorCode}），请点击“刷新”重试`, 'warn'); });
  $('#embeddedViewHost').appendChild(view); embeddedViews.set(tab.id, view); tab.suspended = false; tab.networkState = 'connecting'; return view;
}
/* 后台常驻：启动（登录）后错峰为每个账号创建页面，未激活的账号隐藏在后台持续在线。 */
let embeddedWarmTimer = 0;
const EMBEDDED_WARM_GAP_MS = 1200;
function isAuthLocked() { const gate = document.getElementById('authGate'); return Boolean(gate && !gate.hidden); }
function warmNextEmbeddedTab() {
  embeddedWarmTimer = 0;
  if (isAuthLocked()) return;
  const next = sortedEmbeddedTabs().find((tab) => !embeddedViews.has(tab.id) && !tab.crashGuardOpen);
  if (!next) return;
  const view = createEmbeddedView(next);
  if (next.id !== activeEmbeddedTab) view.hidden = true;
  renderEmbeddedTabs();
  embeddedWarmTimer = setTimeout(warmNextEmbeddedTab, EMBEDDED_WARM_GAP_MS);
}
function scheduleEmbeddedWarmup(delay = 600) {
  if (embeddedWarmTimer) return;
  embeddedWarmTimer = setTimeout(warmNextEmbeddedTab, delay);
}
function rebuildEmbeddedTabInBackground(id) {
  const tab = embeddedTabs.get(id);
  if (!tab || embeddedViews.has(id) || tab.crashGuardOpen) return;
  if (activeEmbeddedTab === id && !$('#embeddedAppPanel').hidden) { activateEmbeddedTab(id); return; }
  const view = createEmbeddedView(tab);
  view.hidden = id !== activeEmbeddedTab;
  renderEmbeddedTabs();
}
function applyEmbeddedTheme(tab) {
  const panel = $('#embeddedAppPanel');
  panel.dataset.tabTheme = tab.theme || 'dark';
  panel.dataset.tabAccent = tab.accent || 'cyber';
}
function activateEmbeddedTab(id) {
  const panel = $('#embeddedAppPanel'); const tab = embeddedTabs.get(id); if (!tab) return;
  activeEmbeddedTab = id; ctState.appFilter = tabAppId(tab); tab.lastUsedAt = ++embeddedUsageClock; panel.hidden = false; panel.classList.remove('app-center-mode'); applyEmbeddedTheme(tab); $('#signalLinkingNotice').hidden = true; const view = embeddedViews.get(id) || createEmbeddedView(tab);
  // 只有原生 Signal 标签需要“翻译输入框”按钮；其它应用在页面内已自带操作条。
  const signalButton = $('#embeddedSignalTranslate');
  if (signalButton) signalButton.hidden = !(tab.native && tabAppId(tab) === 'signal');
  try { localStorage.setItem(APP_ACTIVE_TAB_KEY, id); } catch { /* ignore */ }
  updateEmbeddedToolbarReservation();
  embeddedViews.forEach((item, viewId) => { item.hidden = viewId !== id; setEmbeddedBackgroundPolicy(item, viewId !== id); });
  setEmbeddedBackgroundPolicy(view, false); syncAllNativeTabsNow(); scheduleNativeSync(); renderEmbeddedTabs(); updateEmbeddedNetworkBanner(); renderEmbeddedTranslationSettings();
}
function nextEmbeddedTabName(name) {
  const used = new Set(Array.from(embeddedTabs.values()).filter((tab) => tab.name === name).map((tab) => tab.customName || tab.name));
  if (!used.has(name)) return name;
  for (let index = 2; index < 100; index += 1) { if (!used.has(`${name} ${index}`)) return `${name} ${index}`; }
  return `${name} ${used.size + 1}`;
}
function openEmbeddedApp(name, url) {
  if (!/^https:\/\//i.test(url)) { toast('应用地址必须使用 HTTPS', 'warn'); return; }
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'app';
  const id = `${base}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const appId = /web\.whatsapp\.com/i.test(url) ? 'whatsapp' : /web\.telegram\.org/i.test(url) ? 'telegram' : 'generic';
  embeddedTabs.set(id, { id, name, appId, url, customName: nextEmbeddedTabName(name), order: embeddedTabs.size, createdAt: Date.now(), theme: 'dark', accent: 'cyber', lastUsedAt: 0, networkState: 'connecting', translation: { ...DEFAULT_EMBEDDED_TRANSLATION } });
  saveEmbeddedMeta(); activateEmbeddedTab(id);
}
function openNativeApp(appId, name, options = {}) {
  const id = `${appId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  embeddedTabs.set(id, { id, appId, name, native: true, url: `native://${appId}`, customName: nextEmbeddedTabName(name), order: embeddedTabs.size, createdAt: Date.now(), theme: 'dark', accent: 'cyber', lastUsedAt: 0, networkState: 'connecting', nativeState: 'idle', autoInstall: Boolean(options.autoInstall), translation: { ...DEFAULT_EMBEDDED_TRANSLATION } });
  saveEmbeddedMeta(); activateEmbeddedTab(id);
  return id;
}
function installAndLaunchSignal() {
  // 每次点击都会新建一个独立的 Signal 账号标签；未安装时在标签内自动走官方安装流程。
  openNativeApp('signal', 'Signal', { autoInstall: true });
  toast('正在启动官方 Signal Desktop 独立账号…', 'success');
}
async function openCommunicationApp(app) {
  if (app.id === 'signal') { installAndLaunchSignal(); return; }
  const launched = await Promise.resolve(api.launchCommunication?.(app.id, app.url)).catch(() => null);
  if (launched?.ok && launched.embedded) { openEmbeddedApp(app.name, launched.url); toast(`已在云端翻译内打开 ${app.name}`, 'success'); }
  else toast(`${app.name} 页面未打开`, 'warn');
}
async function askConfirmation(title, message, acceptText = '确认') {
  return new Promise((resolve) => {
    const overlay = $('#confirmOverlay'); if (!overlay) return resolve(window.confirm(message));
    $('#confirmTitle').textContent = title; $('#confirmMessage').textContent = message; $('#confirmAccept').textContent = acceptText; overlay.hidden = false;
    const finish = (value) => { overlay.hidden = true; $('#confirmAccept').onclick = null; $('#confirmCancel').onclick = null; resolve(value); };
    $('#confirmAccept').onclick = () => finish(true); $('#confirmCancel').onclick = () => finish(false);
  });
}
async function closeEmbeddedApp() {
  const closingId = activeEmbeddedTab;
  const closingTab = closingId ? embeddedTabs.get(closingId) : null;
  if (!closingId || !closingTab) return;
  const label = closingTab.customName || closingTab.name;
  if (!await askConfirmation('关闭应用标签', `确定关闭“${label}”吗？关闭后将永久删除此窗口的登录会话、缓存和本地数据，不能恢复。`, '确认关闭')) return;
  const panel = $('#embeddedAppPanel'); panel.classList.remove('translation-open', 'app-center-mode'); $('#embeddedTranslateToggle').setAttribute('aria-expanded', 'false'); $('#embeddedTranslateToggle').textContent = '翻译设置'; const keys = sortedEmbeddedTabs().map((tab) => tab.id); const closingIndex = keys.indexOf(closingId);
  const view = embeddedViews.get(closingId);
  const partition = view?.getAttribute('partition') || `persist:cloudtranslate-tab-${closingId}`;
  if (view) { if (closingTab.native) view._nativeResizeObserver?.disconnect?.(); view.stop?.(); view.remove(); embeddedViews.delete(closingId); }
  if (closingTab.native) { closingTab.nativeState = 'closing'; nativeLastBounds.delete(closingId); await Promise.resolve(api.closeSignalAccount?.({ tabId: closingId, purge: true })).catch(() => null); }
  clearReconnect(closingId); clearWhatsAppRecovery(closingId); clearTimeout(signalRestartTimers.get(closingId)); signalRestartTimers.delete(closingId); embeddedTabs.delete(closingId);
  if (!closingTab.native && api.clearWebViewData) await api.clearWebViewData(partition).catch(() => {});
  const remaining = sortedEmbeddedTabs(); remaining.forEach((tab, index) => { tab.order = index; }); saveEmbeddedMeta();
  const next = remaining[Math.min(Math.max(closingIndex, 0), remaining.length - 1)];
  if (next) activateEmbeddedTab(next.id); else { activeEmbeddedTab = null; panel.hidden = true; panel.classList.remove('app-center-mode'); saveEmbeddedMeta(); renderEmbeddedTabs(); updateEmbeddedToolbarReservation(); }
}
function editEmbeddedTabName(id) {
  const tab = embeddedTabs.get(id); if (!tab) return;
  const overlay = $('#renameOverlay'); const input = $('#renameInput');
  input.value = tab.customName || tab.name; overlay.hidden = false; input.focus(); input.select();
  const finish = (save) => { overlay.hidden = true; $('#renameAccept').onclick = null; $('#renameCancel').onclick = null; if (!save) return; const value = input.value.trim(); if (!value) { toast('名称不能为空', 'warn'); return; } tab.customName = value.slice(0, 40); saveEmbeddedMeta(); renderEmbeddedTabs(); renderEmbeddedTranslationSettings(); toast('任务栏名称已更新', 'success'); };
  $('#renameAccept').onclick = () => finish(true); $('#renameCancel').onclick = () => finish(false);
  input.onkeydown = (event) => { if (event.key === 'Enter') finish(true); if (event.key === 'Escape') finish(false); };
}
function showEmbeddedTabMenu(id, event) {
  const menu = $('#embeddedTabMenu'); const tab = embeddedTabs.get(id); if (!tab) return;
  contextTabId = id; menu.hidden = false;
  const rect = $('#embeddedAppPanel').getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(event.clientX - rect.left, rect.width - 190))}px`;
  menu.style.top = `${Math.max(48, Math.min(event.clientY - rect.top, rect.height - 230))}px`;
}
function updateEmbeddedTabStyle(change) {
  const tab = embeddedTabs.get(contextTabId); if (!tab) return;
  Object.assign(tab, change); saveEmbeddedMeta(); applyEmbeddedTheme(tab); renderEmbeddedTabs(); $('#embeddedTabMenu').hidden = true;
  toast('标签页外观已更新', 'success');
}
function showEmbeddedPicker() {
  const picker = $('#embeddedPicker'); picker.hidden = !picker.hidden;
  if (picker.hidden) return;
  picker.innerHTML = APPS.map((app) => `<button type="button" data-picker-app="${app.id}">${GLYPHS[app.glyph]}<span>${app.name}</span></button>`).join('');
}

function translateEmbeddedMessage() {
  const input = $('#embeddedSourceText').value.trim();
  const source = $('#embeddedSourceLang').value;
  const target = $('#embeddedTargetLang').value;
  const output = $('#embeddedOutputText');
  if (!input) {
    toast('请先输入需要翻译的消息', 'warn');
    return;
  }
  const requestId = ++embeddedTranslationRequestId;
  const sourceSnapshot = input;
  const sourceLangSnapshot = source;
  const targetSnapshot = target;
  output.classList.remove('has-result');
  output.textContent = '正在翻译…';
  setTimeout(() => {
    if (requestId !== embeddedTranslationRequestId) return;
    output.textContent = DEMO_RESULT[targetSnapshot] || input;
    output.classList.add('has-result');
    if (sourceSnapshot === $('#embeddedSourceText').value.trim()) {
      toast(`消息翻译完成（${LANG_NAMES[sourceLangSnapshot]} → ${LANG_NAMES[targetSnapshot]}）`, 'success');
    }
  }, 280);
}

function bindAppCenter() {
  $('#appSearch').addEventListener('input', (e) => { appQuery = e.target.value; renderApps(); });
  $('#appGrid').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action="open"]'); if (!btn) return;
    const app = APPS.find((a) => a.id === btn.closest('.app-card')?.dataset.id); if (!app || openingApps.has(app.id)) return;
    openingApps.add(app.id); btn.disabled = true;
    try { await openCommunicationApp(app); }
    catch { toast(`${app.name} 启动失败`, 'warn'); }
    openingApps.delete(app.id); btn.disabled = false;
  });
  $('#embeddedReload').addEventListener('click', async () => {
    const tab = activeEmbeddedTab ? embeddedTabs.get(activeEmbeddedTab) : null; if (!tab) return;
    if (tab.native) {
      // Signal 是原生窗口，网页 reload 无效；这里重新显示、重新嵌入并恢复标签位置。
      if (tab.nativeState === 'not-installed') { await installSignalForTab(tab); return; }
      const host = embeddedViews.get(tab.id);
      if (!host) { activateEmbeddedTab(tab.id); }
      const button = $('#embeddedReload');
      if (button) button.disabled = true;
      toast('正在刷新 Signal 窗口…', 'info');
      const result = await Promise.resolve(api.reloadSignalAccount?.(nativeHostPlacement(tab, host || embeddedViews.get(tab.id)))).catch((error) => ({ ok: false, error: error?.message }));
      if (button) button.disabled = false;
      if (result?.ok) { applyNativeState(tab, result.state === 'embedded' ? 'embedded' : 'starting'); scheduleNativeSync(); toast(result.restarted ? 'Signal 已重新启动并嵌入当前标签' : 'Signal 窗口已刷新', 'success'); }
      else toast(`Signal 刷新失败：${result?.error || '请稍后重试'}`, 'warn');
      return;
    }
    if (!embeddedViews.has(tab.id)) { activateEmbeddedTab(tab.id); reconnectEmbeddedTab(tab.id, true); } else { tab.whatsappReloads = 0; getActiveEmbeddedView()?.reload?.(); }
  });
  $('#embeddedSignalTranslate')?.addEventListener('click', async () => {
    const tab = activeEmbeddedTab ? embeddedTabs.get(activeEmbeddedTab) : null; if (!tab) return;
    if (tab.nativeState === 'not-installed') { await installSignalForTab(tab); return; }
    const button = $('#embeddedSignalTranslate'); if (button) button.disabled = true;
    toast('正在读取 Signal 输入框…', 'info');
    const result = await Promise.resolve(api.translateSignalComposer?.({ tabId: tab.id })).catch((error) => ({ ok: false, error: error?.message }));
    if (button) button.disabled = false;
    if (!result?.ok) toast(result?.error || 'Signal 翻译失败', 'warn');
    // 翻译中的状态、回翻和发送都由当前聊天输入框上方的确认条显示。
  });
  $('#embeddedTranslateToggle').addEventListener('click', () => {
    const panel = $('#embeddedAppPanel');
    const open = !panel.classList.contains('translation-open');
    panel.classList.toggle('translation-open', open);
    $('#embeddedTranslateToggle').setAttribute('aria-expanded', String(open));
    $('#embeddedTranslateToggle').textContent = open ? '关闭设置' : '翻译设置';
    if (open) renderEmbeddedTranslationSettings();
    if (typeof scheduleNativeSync === 'function') scheduleNativeSync();
  });
  $('#embeddedAdd').addEventListener('click', (event) => { event.stopPropagation(); goTo('appcenter'); });
  $('#embeddedPicker').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-picker-app]'); if (!button) return;
    const app = APPS.find((item) => item.id === button.dataset.pickerApp); if (!app) return;
    $('#embeddedPicker').hidden = true;
    await openCommunicationApp(app);
  });
  $('#embeddedTabs').addEventListener('click', (event) => {
    const close = event.target.closest('[data-tab-close]'); if (close) { activeEmbeddedTab = close.dataset.tabClose; closeEmbeddedApp(); return; }
    const tab = event.target.closest('[data-tab-id]'); if (tab) activateEmbeddedTab(tab.dataset.tabId);
  });
  $('#embeddedTabs').addEventListener('contextmenu', (event) => { const tab = event.target.closest('[data-tab-id]'); if (tab) { event.preventDefault(); showEmbeddedTabMenu(tab.dataset.tabId, event); } });
  $('#embeddedTabMenu').addEventListener('click', (event) => {
    const action = event.target.closest('[data-tab-menu-action]')?.dataset.tabMenuAction;
    const theme = event.target.closest('[data-tab-menu-theme]')?.dataset.tabMenuTheme;
    const accent = event.target.closest('[data-tab-menu-accent]')?.dataset.tabMenuAccent;
    if (action === 'rename') { $('#embeddedTabMenu').hidden = true; editEmbeddedTabName(contextTabId); }
    else if (theme) updateEmbeddedTabStyle({ theme });
    else if (accent) updateEmbeddedTabStyle({ accent });
  });
  $('#embeddedTabs').addEventListener('dragstart', (event) => { const tab = event.target.closest('[data-tab-id]'); if (tab) { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', tab.dataset.tabId); tab.classList.add('is-dragging'); } });
  $('#embeddedTabs').addEventListener('dragend', (event) => event.target.closest('[data-tab-id]')?.classList.remove('is-dragging'));
  $('#embeddedTabs').addEventListener('dragover', (event) => { const target = event.target.closest('[data-tab-id]'); if (target) { event.preventDefault(); target.classList.add('is-drag-over'); } });
  $('#embeddedTabs').addEventListener('dragleave', (event) => event.target.closest('[data-tab-id]')?.classList.remove('is-drag-over'));
  $('#embeddedTabs').addEventListener('drop', (event) => {
    const target = event.target.closest('[data-tab-id]'); const sourceId = event.dataTransfer.getData('text/plain'); if (!target || !sourceId || target.dataset.tabId === sourceId) return;
    event.preventDefault(); const ordered = sortedEmbeddedTabs(); const sourceIndex = ordered.findIndex((tab) => tab.id === sourceId); const targetIndex = ordered.findIndex((tab) => tab.id === target.dataset.tabId); const [moved] = ordered.splice(sourceIndex, 1); ordered.splice(targetIndex, 0, moved); ordered.forEach((tab, index) => { tab.order = index; }); saveEmbeddedMeta(); renderEmbeddedTabs();
  });
  document.addEventListener('click', (event) => {
    if (!event.target.closest('#embeddedPicker') && !event.target.closest('#embeddedAdd')) $('#embeddedPicker').hidden = true;
    if (!event.target.closest('#embeddedTabMenu') && !event.target.closest('[data-tab-id]')) $('#embeddedTabMenu').hidden = true;
  });
  $('#embeddedTranslateButton')?.addEventListener('click', translateEmbeddedMessage);
  $('#embeddedNetworkRetry').addEventListener('click', async () => {
    const tab = activeEmbeddedTab ? embeddedTabs.get(activeEmbeddedTab) : null; if (!tab) return;
    if (tab.native) { if (tab.nativeState === 'not-installed') installSignalForTab(tab); else startSignalTab(tab); return; }
    if (!embeddedViews.has(tab.id)) activateEmbeddedTab(tab.id);
    const view = embeddedViews.get(tab.id);
    if (tab.name === 'WhatsApp' && tab.networkState === 'error' && view && api.repairWhatsAppWebView) {
      // 仅在用户手动重试时修复 Service Worker / Cache Storage，Cookie、IndexedDB 登录数据保留。
      tab.whatsappReloads = 0; setTabNetworkState(tab.id, 'connecting');
      await Promise.resolve(api.repairWhatsAppWebView(view.getAttribute('partition'))).catch(() => null);
    }
    reconnectEmbeddedTab(tab.id, true);
  });
  $('#signalOpenDesktop')?.addEventListener('click', () => { const tab = activeEmbeddedTab ? embeddedTabs.get(activeEmbeddedTab) : null; if (tab?.native) startSignalTab(tab); else installAndLaunchSignal(); });
  $('#signalOfficialHelp')?.addEventListener('click', () => api.openExternal?.('https://support.signal.org/hc/en-us/articles/360007320551-Linked-Devices'));
}

window.addEventListener('offline', () => {
  embeddedTabs.forEach((tab) => { if (embeddedViews.has(tab.id)) { clearReconnect(tab.id); setTabNetworkState(tab.id, 'offline'); } });
  updateEmbeddedNetworkBanner();
});
window.addEventListener('online', () => {
  toast('网络已恢复，正在重新连接受影响的应用…', 'success');
  reconnectEmbeddedTabs();
  updateEmbeddedNetworkBanner();
});

/* ---------------------------- 窗口控制 ---------------------------- */

function bindWindowControls() {
  $('#btnMinimize')?.addEventListener('click', () => api.minimize?.());
  $('#btnMaximize')?.addEventListener('click', () => api.toggleMaximize?.());
  $('#btnClose')?.addEventListener('click', () => api.close?.());

  $('#titlebarDrag')?.addEventListener('dblclick', () => api.toggleMaximize?.());

  api.onMaximizedChange?.((isMax) => {
    $('.icon-max').hidden = isMax;
    $('.icon-restore').hidden = !isMax;
    scheduleNativeSync();
  });
  window.addEventListener('resize', scheduleNativeSync);
}

/* ---------------------------- 版本信息 ---------------------------- */

async function fillAppInfo() {
  let info = {};
  try {
    info = (await api.getInfo?.()) || {};
  } catch {
    info = {};
  }
  const version = info.version || '1.0.1';
  const platformMap = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
  const platformText = `${platformMap[info.platform] || '未知系统'} · ${info.arch || '—'}`;

  const setText = (selector, value) => { const node = $(selector); if (node) node.textContent = value; };
  setText('#statVersion', `v${version}`);
  setText('#sideVersion', `v${version}`);
  setText('#kvAppVersion', `v${version}`);
  setText('#kvElectron', info.electron || api.versions?.electron || '—');
  setText('#kvChrome', info.chrome || api.versions?.chrome || '—');
  setText('#kvNode', info.node || api.versions?.node || '—');
  setText('#kvLocale', info.locale || '—');
  setText('#envPlatform', platformText);

  setText('#aboutAppVersion', `v${version}`);
  setText('#aboutVersionTag', `v${version}`);
  setText('#aboutElectron', info.electron || api.versions?.electron || '—');
  setText('#aboutChrome', info.chrome || api.versions?.chrome || '—');
  setText('#aboutNode', info.node || api.versions?.node || '—');
  setText('#aboutPlatform', platformText);
  setText('#aboutLocale', info.locale || '—');
  return info;
}

function compareVersions(a, b) {
  const left = String(a || '0').split('.').map(Number);
  const right = String(b || '0').split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

function formatBytes(value) {
  const size = Number(value) || 0;
  if (size <= 0) return '0 MB';
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function showUpdatePrompt(current, next, downloadUrl = '') {
  const version = String(next);
  if (promptedUpdateVersion === version && !$('#updateOverlay').hidden) return;
  promptedUpdateVersion = version;
  activeUpdateVersion = version;
  const state = updateStates.get(version) || { status: 'idle', downloadUrl: '' };
  state.downloadUrl = downloadUrl || state.downloadUrl;
  updateStates.set(version, state);

  const overlay = $('#updateOverlay');
  const btn = $('#btnApplyUpdate');
  const laterBtn = $('#btnUpdateLater');
  const cancelBtn = $('#btnCancelUpdate');
  const browserBtn = $('#btnUpdateBrowser');
  const progress = $('#updateProgress');
  const progressText = $('#updateProgressText');
  const progressBar = $('#updateProgressBar');
  const progressDetail = $('#updateProgressDetail');
  const status = $('#updateStatus');

  $('#updateCurrentVersion').textContent = `v${current}`;
  $('#updateNextVersion').textContent = `v${version}`;
  overlay.hidden = false;

  const renderState = () => {
    const downloading = state.status === 'downloading';
    cancelBtn.hidden = !downloading;
    laterBtn.hidden = downloading;
    browserBtn.hidden = downloading;
    progress.hidden = state.status === 'idle' || state.status === 'failed' || state.status === 'cancelled';
    if (state.status === 'downloaded') {
      btn.disabled = false;
      btn.textContent = '确认安装';
      status.textContent = `v${version} 已下载完成并校验通过。确认后启动安装程序，期间不会影响你继续使用翻译器。`;
      progressText.textContent = '100%';
      progressBar.style.width = '100%';
      progressBar.classList.remove('is-indeterminate');
      progressDetail.textContent = '下载完成 · 已通过 SHA-256 完整性校验';
    } else if (downloading) {
      btn.disabled = true;
      btn.textContent = '下载中…';
      status.textContent = '正在后台下载更新包，可随时取消，你仍可正常使用翻译器…';
      progressText.textContent = '连接中…';
      progressBar.classList.remove('is-indeterminate');
      progressDetail.textContent = '正在连接更新服务器…';
    } else if (state.status === 'failed') {
      btn.disabled = false;
      btn.textContent = '重试下载';
      status.textContent = state.error || '下载失败，请检查网络后重试。';
      progressDetail.textContent = '';
    } else if (state.status === 'cancelled') {
      btn.disabled = false;
      btn.textContent = '重新下载';
      status.textContent = '已取消本次下载，需要时可以重新开始。';
      progressDetail.textContent = '';
    } else {
      btn.disabled = false;
      btn.textContent = '立即更新';
      status.textContent = '点击“立即更新”后将在云端翻译内下载新版安装包；网络不稳定时会自动断点续传并切换加速线路。';
      progressDetail.textContent = '';
    }
  };
  renderState();

  laterBtn.onclick = () => { overlay.hidden = true; };
  browserBtn.onclick = async () => {
    const result = await api.openUpdatePage?.().catch?.(() => null);
    if (result && result.ok === false) toast('无法打开浏览器，请手动访问 GitHub Releases', 'warn');
  };
  cancelBtn.onclick = async () => {
    cancelBtn.disabled = true;
    await api.cancelUpdate?.({ version }).catch?.(() => null);
    cancelBtn.disabled = false;
    state.status = 'cancelled';
    renderState();
  };

  btn.onclick = async () => {
    if (state.status === 'downloaded' && api.installUpdate) {
      btn.disabled = true;
      state.status = 'installing';
      btn.textContent = '安装中…';
      status.textContent = `正在启动 v${version} 安装程序，请确认 Windows 系统权限。`;
      const installResult = await api.installUpdate({ version }).catch?.(() => null);
      if (installResult?.ok) {
        btn.textContent = '安装程序已启动';
        status.textContent = '安装程序已启动，云端翻译正在安全退出以释放旧版文件。安装完成后重新打开即可使用新版本。';
        toast(`已确认安装 v${version}`, 'success');
      } else {
        state.status = 'downloaded';
        btn.disabled = false;
        btn.textContent = '确认安装';
        status.textContent = `启动安装失败：${installResult?.error || '请稍后重试'}`;
        toast(status.textContent, 'warn');
      }
      return;
    }
    if (state.status === 'downloading') return;
    if (!state.downloadUrl || !api.downloadUpdate) {
      const fallback = await api.openUpdatePage?.().catch?.(() => null);
      status.textContent = fallback?.ok ? '已在浏览器打开下载页面。' : '请在浏览器中打开 GitHub Releases 手动下载。';
      return;
    }
    state.status = 'downloading';
    state.error = '';
    renderState();
    const result = await api.downloadUpdate({ version, url: state.downloadUrl }).catch?.(() => null);
    if (result?.ok) {
      try { localStorage.setItem(UPDATE_STORE_KEY, version); } catch { /* 忽略存储异常 */ }
      state.status = 'downloaded';
      renderState();
      toast(`v${version} 更新包已下载完成`, 'success');
      return;
    }
    if (result?.cancelled) {
      state.status = 'cancelled';
      renderState();
      return;
    }
    state.status = 'failed';
    state.error = `下载失败：${result?.error || '网络不可用'}。可以重试，或点“浏览器下载”手动获取安装包。`;
    renderState();
    toast(`更新下载失败：${result?.error || '网络错误'}`, 'warn');
  };
}
async function checkForUpdate(info, { manual = false, announce = true } = {}) {
  const current = info.version || '1.0.3';
  settings.autoUpdate = true;
  if (updateCheckInFlight) return { busy: true };
  updateCheckInFlight = true;
  try {
    const remote = await api.checkUpdate?.().catch?.(() => null);
    if (remote?.ok && compareVersions(remote.version, current) > 0) {
      showUpdatePrompt(current, remote.version, remote.downloadUrl);
      return { update: true, remote };
    }
    if (manual) {
      if (remote?.ok) toast(`当前已是最新版本 v${current}`, 'success');
      else toast(`更新检查失败：${remote?.error || '网络不可用'}`, 'warn');
    }
    // GitHub 暂时不可用时保留本地版本记忆，不阻塞应用启动。
    let lastSeen = UPDATE_BASELINE_VERSION;
    try { lastSeen = localStorage.getItem(UPDATE_STORE_KEY) || UPDATE_BASELINE_VERSION; } catch { /* 忽略存储异常 */ }
    if (!remote?.ok && compareVersions(current, lastSeen) > 0) {
      showUpdatePrompt(lastSeen, current);
    } else if (announce) {
      showReleaseAnnouncement(current);
    }
    return { update: false, remote };
  } finally {
    updateCheckInFlight = false;
  }
}

function renderSecurityScan(result) {
  const findings = $('#securityFindings');
  const files = $('#securityReviewFiles');
  if (!result?.ok) { toast(result?.error || '安全诊断失败', 'warn'); return; }
  const findingList = Array.isArray(result.findings) ? result.findings : [];
  const reviewList = Array.isArray(result.reviewFiles) ? result.reviewFiles : [];
  const warnings = findingList.filter((item) => item.severity === 'warn').length;
  const score = warnings ? `${warnings} 项需复核` : '状态良好';
  $('#securityScore').textContent = score;
  $('#securityScore').className = `security-score ${warnings ? 'security-warn' : 'security-pass'}`;
  $('#securityScanMeta').textContent = `扫描时间：${new Date(result.scannedAt).toLocaleString()} · 只读检查，未修改系统。`;
  const labels = { pass: '通过', warn: '需复核', info: '提示' };
  findings.innerHTML = findingList.map((item) => `<article class="security-finding"><div><h3>${item.title}</h3><p>${item.detail}</p><p class="action">建议：${item.action}</p></div><span class="tag ${item.severity === 'warn' ? 'tag-warning' : 'tag-muted'}">${labels[item.severity] || '提示'}</span></article>`).join('');
  if (!reviewList.length) { files.innerHTML = '<span class="muted">没有发现需要用户复核的应用数据文件。</span>'; return; }
  files.innerHTML = reviewList.map((file) => `<div class="security-file"><span title="${file}">${file}</span><button class="btn btn-danger btn-sm" data-security-file="${file}">确认隔离</button></div>`).join('');
  $$('[data-security-file]', files).forEach((button) => button.addEventListener('click', async () => {
    const file = button.dataset.securityFile;
    if (!await askConfirmation('确认风险隔离', `将文件移动到云端翻译专属隔离目录？\n\n${file}\n\n不会删除文件，也不会修改系统目录。`, '确认隔离')) return;
    button.disabled = true;
    const response = await api.quarantineSecurityFile?.(file).catch?.(() => null);
    toast(response?.ok ? '文件已隔离，未删除' : `隔离失败：${response?.error || '未知错误'}`, response?.ok ? 'success' : 'warn');
    if (response?.ok) runSecurityScan(); else button.disabled = false;
  }));
}

async function showSecurityAlert(payload) { const files = payload?.files || []; const first = files[0] || '检测到需要复核的应用数据'; const ok = await askConfirmation('安全监控发现风险', `${payload?.reason || '应用数据发生变化'}。

发现 ${files.length} 个需要复核的项目，示例：${first}

是否立即打开安全监控中心查看证据？`, '查看并处理'); if (ok) { goTo('security'); renderSecurityScan(payload.result); } }

function renderWindowsSecurityStatus(result) {
  const en = settings.language === 'en-US';
  const meta = $('#securityWindowsMeta'); const defender = $('#securityDefenderStatus'); const firewall = $('#securityFirewallStatus');
  if (!meta || !defender || !firewall) return;
  if (!result?.ok) {
    meta.textContent = en ? 'Unavailable' : '暂不可用';
    defender.textContent = result?.supported === false ? (en ? 'Windows only' : '仅支持 Windows') : (en ? 'Check failed' : '检查失败');
    firewall.textContent = en ? 'Check failed' : '检查失败';
    return;
  }
  const d = result.defender || {};
  const f = Array.isArray(result.firewall) ? result.firewall : [result.firewall].filter(Boolean);
  const defenderOn = Boolean(d.AMServiceEnabled && d.AntivirusEnabled && d.RealTimeProtectionEnabled);
  const firewallOn = f.length > 0 && f.every((item) => Boolean(item.Enabled));
  defender.textContent = defenderOn ? (en ? 'Protected' : '防护正常') : (en ? 'Needs attention' : '需要关注');
  firewall.textContent = firewallOn ? (en ? 'Enabled' : '已启用') : (en ? 'Needs attention' : '需要关注');
  defender.className = defenderOn ? 'security-pass' : 'security-warn'; firewall.className = firewallOn ? 'security-pass' : 'security-warn';
  meta.textContent = result.checkedAt ? new Date(result.checkedAt).toLocaleTimeString() : (en ? 'Checked' : '已检查');
}

async function runSecurityScan() {
  const button = $('#btnSecurityScan');
  button.disabled = true;
  button.textContent = settings.language === 'en-US' ? 'Checking app…' : '应用自检中…';
  const result = await api.securityScan?.().catch?.(() => null);
  if (result) renderSecurityScan(result); else toast('安全诊断 IPC 未响应', 'warn');
  button.disabled = false;
  button.textContent = settings.language === 'en-US' ? 'Run app self-check' : '运行应用自检';
}

function showReleaseAnnouncement(version) {
  const notes = RELEASE_NOTES[String(version)];
  if (!notes) return;
  let lastSeen = '';
  try { lastSeen = localStorage.getItem(RELEASE_NOTICE_KEY) || ''; } catch { /* 忽略存储异常 */ }
  if (lastSeen === String(version)) return;

  $('#releaseTitle').textContent = `云端翻译 v${version} 已更新`;
  $('#releaseSummary').textContent = notes.summary;
  $('#releaseList').innerHTML = notes.items.map((item) => `<li>${item}</li>`).join('');
  $('#releaseOverlay').hidden = false;
  $('#btnReleaseAck').onclick = () => {
    try { localStorage.setItem(RELEASE_NOTICE_KEY, String(version)); } catch { /* 忽略存储异常 */ }
    $('#releaseOverlay').hidden = true;
    toast(`已查看 v${version} 更新公告`, 'success');
  };
}

function renderHomeRelease(version) {
  const key = String(version || ''); const notes = RELEASE_NOTES[key] || RELEASE_NOTES[Object.keys(RELEASE_NOTES)[0]]; if (!notes) return;
  $('#homeReleaseVersion').textContent = `v${key}`; $('#homeReleaseSummary').textContent = notes.summary; $('#homeReleaseList').innerHTML = notes.items.map((item) => `<li>${item}</li>`).join('');
}
let updateScheduleTimer = null;
let lastInteractionUpdateCheck = 0;
function scheduleUpdateCheck(delay = 800, force = false) {
  if (!currentAppInfo) return;
  const now = Date.now(); if (!force && now - lastInteractionUpdateCheck < 120000) return;
  lastInteractionUpdateCheck = now; clearTimeout(updateScheduleTimer); updateScheduleTimer = setTimeout(() => checkForUpdate(currentAppInfo, { announce: false }), delay);
}

/* ---------------------------- 事件绑定 ---------------------------- */

function bindEvents() {
  $('#nav').addEventListener('click', (e) => {
    const item = e.target.closest('.nav-item');
    if (item) goTo(item.dataset.page);
  });

  $('#themeToggle').addEventListener('click', () => {
    settings.theme = resolvedTheme() === 'dark' ? 'light' : 'dark';
    saveSettings();
    applyTheme();
    toast(`已切换为${THEME_LABELS[settings.theme]}`);
  });

  $('#themeSegment').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-theme-value]');
    if (!btn) return;
    settings.theme = btn.dataset.themeValue;
    saveSettings();
    applyTheme();
  });

  $('#swatches').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-accent]');
    if (!btn) return;
    settings.accent = btn.dataset.accent;
    saveSettings();
    applyTheme();
    toast('霓虹主题色已更新');
  });

  $('#systemLanguage')?.addEventListener('change', (event) => {
    settings.language = event.target.value === 'en-US' ? 'en-US' : 'zh-CN';
    saveSettings();
    applyLanguage();
    toast(settings.language === 'en-US' ? 'Language changed to English' : '系统语言已切换为简体中文', 'success');
  });

  $('#gridSwitch').addEventListener('click', () => {
    settings.grid = !settings.grid;
    saveSettings();
    applyTheme();
  });

  $('#motionSwitch').addEventListener('click', () => {
    settings.motion = !settings.motion;
    saveSettings();
    applyTheme();
  });


  $('#traySwitch').addEventListener('click', () => {
    settings.minimizeToTray = !settings.minimizeToTray;
    saveSettings();
    applyTheme();
    syncNativeSettings();
    toast(settings.minimizeToTray ? '关闭时最小化到托盘已开启' : '关闭时最小化到托盘已关闭', settings.minimizeToTray ? 'success' : 'warn');
  });

  $('#notificationSwitch').addEventListener('click', () => {
    settings.notifications = !settings.notifications;
    saveSettings();
    applyTheme();
    toast(settings.notifications ? '通知已开启' : '通知已关闭', settings.notifications ? 'success' : 'warn');
  });

  $('#autoStartSwitch').addEventListener('click', () => {
    settings.autoStart = !settings.autoStart;
    saveSettings();
    applyTheme();
    syncNativeSettings();
    toast(settings.autoStart ? '开机自启动已开启' : '开机自启动已关闭', settings.autoStart ? 'success' : 'warn');
  });

  $('#btnReset').addEventListener('click', () => {
    settings = { ...DEFAULT_SETTINGS };
    saveSettings();
    applyTheme();
    syncNativeSettings();
    appQuery = '';
    $('#appSearch').value = '';
    renderApps();
    toast('已恢复默认设置', 'success');
  });

  $('#btnGoAppCenter').addEventListener('click', () => goTo('appcenter'));
  $('#btnSecurityScan').addEventListener('click', runSecurityScan);
  $('#btnWindowsSecurityCheck')?.addEventListener('click', async () => {
    const button = $('#btnWindowsSecurityCheck');
    button.disabled = true;
    button.textContent = settings.language === 'en-US' ? 'Checking…' : '检查中…';
    const result = await api.securityWindowsStatus?.().catch?.(() => null);
    renderWindowsSecurityStatus(result);
    button.disabled = false;
    button.textContent = settings.language === 'en-US' ? 'Check now' : '立即检查';
    if (!result?.ok) toast(result?.error || (settings.language === 'en-US' ? 'Windows security status is unavailable' : 'Windows 安全状态暂不可用'), 'warn');
  });
  $('#btnOpenWindowsSecurity')?.addEventListener('click', async () => {
    const result = await api.openWindowsSecurity?.().catch?.(() => null);
    if (!result?.ok) toast(result?.error || (settings.language === 'en-US' ? 'Unable to open Windows Security' : '无法打开 Windows 安全中心'), 'warn');
  });
  api.onSecurityAlert?.(showSecurityAlert);

  // 其他示例开关
  $$('.switch:not(:disabled)').forEach((sw) => {
    if (sw.closest('#embeddedAppPanel')) return;
    if (sw.id === 'motionSwitch' || sw.id === 'gridSwitch' || sw.id === 'autoUpdateSwitch' || sw.id === 'traySwitch' || sw.id === 'notificationSwitch' || sw.id === 'autoStartSwitch') return;
    sw.addEventListener('click', () => {
      const on = !sw.classList.contains('is-on');
      sw.classList.toggle('is-on', on);
      sw.setAttribute('aria-checked', String(on));
    });
  });

  // 关于页
  $('#btnCheckUpdate').addEventListener('click', async () => {
    const btn = $('#btnCheckUpdate');
    btn.disabled = true;
    btn.textContent = '检查中…';
    const info = currentAppInfo || (await api.getInfo?.().catch?.(() => null)) || {};
    await checkForUpdate(info, { manual: true, announce: false });
    btn.disabled = false;
    btn.textContent = '检查更新';
  });
}

function bindUpdateProgress() {
  api.onUpdateProgress?.(({ version, percent = 0, received = 0, total = 0, indeterminate = false, speed = 0, attempt = 1 } = {}) => {
    if (!version || String(version) !== activeUpdateVersion) return;
    const value = Math.max(0, Math.min(100, Number(percent) || 0));
    const text = $('#updateProgressText');
    const bar = $('#updateProgressBar');
    const detail = $('#updateProgressDetail');
    const state = updateStates.get(String(version));
    if (state) { state.received = received; state.total = total; state.speed = speed; }
    if (text) text.textContent = indeterminate ? formatBytes(received) : `${value}%`;
    if (bar) {
      bar.style.width = indeterminate ? '100%' : `${value}%`;
      bar.classList.toggle('is-indeterminate', Boolean(indeterminate));
    }
    if (detail) {
      const parts = [];
      parts.push(total ? `${formatBytes(received)} / ${formatBytes(total)}` : `已下载 ${formatBytes(received)}`);
      if (speed > 0) parts.push(`${formatBytes(speed)}/s`);
      if (attempt > 1) parts.push(`第 ${attempt} 次尝试（自动续传）`);
      detail.textContent = parts.join(' · ');
    }
  });
}

/* ---------------------------- 启动 ---------------------------- */

function init() {
  applyTheme();
  bindAuthEvents();
  initializeAuth();
  syncNativeSettings();
  bindWindowControls();
  bindEvents();
  bindUpdateProgress();
  bindAppCenter();
  bindNativeHostSync();
  restoreEmbeddedMeta();
  renderApps();
  renderEmbeddedTabs();
  initChatTranslationUi();
  scheduleEmbeddedWarmup(900);
  renderHomeRelease(currentAppInfo?.version || '1.0.21');
  fillAppInfo().then((info) => {
    currentAppInfo = info;
    renderHomeRelease(info.version);
    checkForUpdate(info, { announce: true });
  });
  tickClock();
  setInterval(tickClock, 1000);
  goTo('home');
}

window.addEventListener('focus', () => scheduleUpdateCheck(150, true));
document.addEventListener('visibilitychange', () => {
  embeddedViews.forEach((view) => setEmbeddedBackgroundPolicy(view, document.hidden || view !== getActiveEmbeddedView()));
  if (!document.hidden) scheduleUpdateCheck(150, true);
});
document.addEventListener('pointerdown', () => scheduleUpdateCheck(1600));
document.addEventListener('keydown', () => scheduleUpdateCheck(1600));
document.addEventListener('DOMContentLoaded', init);
