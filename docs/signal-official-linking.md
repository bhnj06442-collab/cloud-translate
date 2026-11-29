# Signal 官方设备配对依据

Signal 官方帮助页说明：Signal Desktop 必须先安装并打开，二维码在桌面端首次安装或重新安装后的链接设备流程中显示；手机端进入 Signal 设置 → 已连接设备 → 连接新设备，再扫描桌面端二维码。

官方来源：

- https://support.signal.org/hc/en-us/articles/360007320551-Linked-Devices
- https://support.signal.org/hc/en-us/articles/360008216551-Installing-Signal
- https://signal.org/download/

Signal 官方没有公开可直接嵌入 Electron WebView 的 Web QR 登录页面。二维码包含官方桌面端创建的临时配对地址和公钥，不能由云端翻译自行生成或伪造。
