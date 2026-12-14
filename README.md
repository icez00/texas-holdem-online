# 轻量线上德州扑克 (Texas Hold'em Online)

零外部依赖（纯 Node.js + 原生 HTML/CSS/JS），极简画面、低流量、专注网络稳定性的朋友联机德州扑克。

## 免服务器云端部署（获得永久固定 HTTPS/WSS 链接）

### 方式一：Render（完全免费、无需绑卡）
1. 在 GitHub 新建一个空仓库（例如 `texas-holdem-online`），在本目录推送代码：
   ```powershell
   git remote add origin https://github.com/<你的用户名>/texas-holdem-online.git
   git push -u origin main
   ```
2. 打开 https://render.com 用 GitHub 登录。
3. 点击 **New +** → **Blueprint**（或 **Web Service**），选中刚推送的 `texas-holdem-online` 仓库。
   - 若选 **Blueprint**：会自动读取项目里的 `render.yaml`，直接点 **Apply** 即可。
   - 若选 **Web Service**：Runtime 选 `Node`，Build Command 留空，Start Command 填 `node server.js`，Instance Type 选 `Free`，Health Check Path 填 `/health`，点 **Create Web Service**。
4. 约 1 分钟后即可获得永久公网链接 `https://xxxx.onrender.com`，发给朋友即可直接联机。
   - *说明*：Render 免费实例在**全员离开 15 分钟后**会自动休眠，下次有人打开时需等待约 20–40 秒冷启动唤醒；一旦进入房间打牌，客户端 6 秒心跳保活不会休眠。

### 方式二：Zeabur（亚洲节点，国内朋友延迟更低）
1. 同样先将本目录推送到 GitHub。
2. 打开 https://zeabur.com 用 GitHub 登录 → 新建项目 → 选择香港/东京/新加坡区域 → **Deploy New Service** → **Git** 选择你的仓库。
3. Zeabur 会自动识别 `Dockerfile` 或 `package.json` 并启动服务，在 **Networking** 里点 **Generate Domain** 即可生成固定 `https://xxxx.zeabur.app` 域名。

## 本地运行与测试
```powershell
npm start          # 启动服务，默认 http://localhost:3456
npm test           # 运行核心规则单元测试
node test/e2e-ws.mjs  # 运行真实 WebSocket 联机与断线重连测试
```
