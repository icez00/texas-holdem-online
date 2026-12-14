---
title: Texas Holdem Online
emoji: ♠️
colorFrom: green
colorTo: gray
sdk: docker
app_port: 7860
---

# 轻量线上德州扑克 (Texas Hold'em Online)

零外部依赖（纯 Node.js + 原生 HTML/CSS/JS），极简画面、低流量、专注网络稳定性的朋友联机德州扑克。

## Hugging Face Spaces 免费免绑卡部署步骤

1. 注册并登录 https://huggingface.co （无需绑定信用卡）。
2. 打开 https://huggingface.co/new-space 新建一个 Space：
   - **Space name**：例如 `texas-holdem`
   - **Select the Space SDK**：选 **Docker** → 模板选 **Blank**
   - **Space hardware**：默认 **CPU basic · 2 vCPU · 16 GB · FREE**
   - 权限选 **Public**（选 Public 朋友点链接免登录即可直接玩）→ 点击 **Create Space**。
3. 把本目录代码推送到新建的 Space（把 `<用户名>` 和 `<Space名>` 换成你自己的）：
   ```powershell
   cd c:\Users\DELL\.opengame\workspace\texas-holdem-online
   git remote add hf https://huggingface.co/spaces/<用户名>/<Space名>
   git push -f hf main
   ```
   *(若提示输入密码，在 https://huggingface.co/settings/tokens 生成一个 **Write** 权限的 Access Token 粘贴即可；也可以直接在网页 **Files → Add file → Upload files** 上传文件。)*
4. 等待约 **30–60 秒**构建变为 **Running** 后，即可直接访问全屏独立网址：
   `https://<用户名>-<Space名>.hf.space`
   点击顶部 **复制链接** 发给朋友即可联机（自带 HTTPS 与 WSS，手机电脑直接打开）。

## 本地运行与测试
```powershell
npm start             # 启动本地服务，默认 http://localhost:3456
npm test              # 运行核心规则单元测试
node test/e2e-ws.mjs  # 运行真实 WebSocket 联机与断线重连测试
```
