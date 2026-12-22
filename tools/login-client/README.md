# gptProvider 远端 OAuth 流水线自动登录客户端

独立零依赖本地客户端，可与 `gptProvider` 运行在**不同电脑**上。

## 核心能力

1. **批量导入待登录账号**：支持导入 GPT 账号（邮箱）、密码、谷歌 2FA 密钥（Base32 或 `otpauth://totp/...`）、SOCKS5 代理 IP（支持 `ip:port:user:pass` / `socks5://user:pass@ip:port` / `http://...`）与备注名。
2. **专属 SOCKS5 代理 + 隔离本地浏览器**：每个账号自动启动独立临时本地代理桥（远程 DNS 解析，支持带账号密码的 SOCKS5）和独立临时浏览器 Profile（不串 Cookie，完成后自动清理）。
3. **自动填表登录 + 实时谷歌 2FA**：在可见本地 Chrome / Edge 窗口中自动填入邮箱、切换密码方式登录、填入密码、实时计算并填入 6 位 TOTP 谷歌动态验证码。
4. **合规人机验证暂停**：遇到 Cloudflare Turnstile / CAPTCHA 人机验证、邮箱一次性验证码或多工作区选择时，绝不尝试绕过，立即暂停并在控制台高亮提示，你在已打开的浏览器窗口中手动完成后自动衔接下一步。
5. **自动捕获 OAuth 回调并同步远端入库（按邮箱去重）**：本机临时监听 `127.0.0.1:1455` 捕获 `http://localhost:1455/auth/callback?...`，直接提交给远端 `gptProvider` 完成官方 Codex 授权并按邮箱自动去重（更新已有账号凭据或跳过重复账号）。
6. **可选本地备份 & 离线授权 JSON 批量推送**：可勾选将成功入库的账号导出保存为本地 `codex-account-<email>.json` 备份，也支持将已有的授权 JSON / 原生 `auth.json` 批量推送至远端 `gptProvider`。

## 运行方式

### 环境要求
- 运行客户端的电脑需安装 **Node.js >= 22.13** 和本地 **Chrome** 或 **Microsoft Edge**（无需安装任何 npm 依赖，也无需在客户端电脑安装 `@openai/codex`）。

### 方式 A：在仓库内启动
```bash
npm run login-client
```

### 方式 B：复制到另一台电脑独立运行
将整个 `tools/login-client/` 目录复制到目标电脑，在该目录下执行：
```bash
node index.js
```
默认监听 `http://127.0.0.1:8790` 并自动打开控制台页面（支持 `--port 8790` 与 `--no-open`）。

## 远端 gptProvider 配置提醒

客户端与 `gptProvider` 不在同一台电脑时，请确认远端 `gptProvider` 的 `.env` 已将远端访问域名/IP 加入 `ALLOWED_HOSTS`，例如：

```env
HOST=0.0.0.0
ALLOWED_HOSTS=localhost,127.0.0.1,你的服务器IP或域名
```

然后在客户端页面填写：
- **远端 gptProvider 地址**：如 `http://你的服务器IP:8787` 或 `https://gpt.example.com`
- **远端管理口令**：远端 `gptProvider` 的管理口令（`adm-...`）

## 支持的批量导入格式

支持 `----`、CSV（逗号）、Tab、竖线 `|` 或 JSON 数组，也支持上传 `.txt / .csv / .json` 文件：

```text
# 邮箱----密码----谷歌2FA密钥(可选)----SOCKS5代理(可选)----备注(可选)
alice@example.com----MyPass123----JBSWY3DPEHPK3PXP----1.2.3.4:1080:user1:pass1----美区01
bob@example.com----MyPass456----socks5://user2:pass2@5.6.7.8:1080
```

## 安全说明

- 控制台仅监听 `127.0.0.1` 并校验回环 `Host` 头，不对外网暴露。
- 待登录账号的密码和谷歌 2FA 密钥**仅保存在当前会话内存中**，不写入磁盘，也不打印到日志。
- 本机配置 `.client-config.json`（仅含远端地址、管理口令与运行偏好）以 `0600` 权限保存在客户端目录中，已被 `.gitignore` 忽略。
