# Ubuntu 服务器部署说明

第 1–12 节是用 IP 和端口直接访问（自签名证书、3443）的做法。用域名并通过宝塔面板等反向代理访问时，第 1–3 节和第 7–10 节照做，证书、端口和访问控制按第 13 节配置。

## 1. 准备环境

```bash
sudo apt update
sudo apt install -y git curl

curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs

node -v
npm -v
```

## 2. 拉取项目

```bash
sudo mkdir -p /opt/leased-line-ledger-system
sudo chown -R "$USER":"$USER" /opt/leased-line-ledger-system

git clone https://github.com/MagicalMiku39/LeasedLineManageSystem.git /opt/leased-line-ledger-system
cd /opt/leased-line-ledger-system
```

GitHub 仓库不包含业务数据库。首次部署后数据库为空，需要重新导入 Excel。

## 3. 安装依赖并初始化

```bash
npm install
npm run db:init
npm run build
```

## 4. 生成 HTTPS 自签名证书

如果你没有正式域名证书，可以先生成自签名证书：

```bash
mkdir -p certs

DNS_NAME=服务器IP或域名

openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout certs/server.key \
  -out certs/server.crt \
  -days 1095 \
  -subj "/CN=${DNS_NAME}" \
  -addext "subjectAltName=DNS:${DNS_NAME},IP:${DNS_NAME},DNS:localhost"
```

自签名证书首次访问时浏览器会提示“不安全”，需要手动信任或继续访问。生产环境如有域名，建议后续换成正式 CA 证书。

## 5. 临时启动 HTTPS

```bash
HOST=0.0.0.0 \
PORT=3443 \
HTTP_REDIRECT_PORT=3001 \
HTTPS_KEY_FILE=certs/server.key \
HTTPS_CERT_FILE=certs/server.crt \
AUTH_COOKIE_SECURE=true \
npm run start:prod
```

访问：

```text
https://服务器IP:3443
```

首次打开时，系统会要求初始化管理员账号：

1. 设置账号和密码，密码至少 8 位。
2. 系统生成 Google Authenticator 设置密钥。
3. 在 Google Authenticator 中选择手动输入密钥。
4. 使用账号、密码和 6 位动态验证码登录。

登录成功后，7 天内可自动登录。会话保存在服务端，浏览器只保存 HttpOnly Cookie。

## 6. 开放防火墙

如果 Ubuntu 开启了 ufw：

```bash
sudo ufw allow 3443/tcp
sudo ufw allow 3001/tcp
sudo ufw status
```

云服务器还需要在云平台安全组放行 TCP `3443`。如果需要 HTTP 自动跳转 HTTPS，也放行 TCP `3001`。

## 7. 配置 systemd 常驻运行

```bash
sudo cp deploy/leased-line.service /etc/systemd/system/leased-line.service
sudo systemctl daemon-reload
sudo systemctl enable leased-line
sudo systemctl start leased-line
sudo systemctl status leased-line
```

查看日志：

```bash
journalctl -u leased-line -f
```

systemd 模板默认：

1. HTTPS 端口：`3443`
2. HTTP 跳转端口：`3001`
3. 证书路径：`/opt/leased-line-ledger-system/certs/server.crt`
4. 私钥路径：`/opt/leased-line-ledger-system/certs/server.key`

## 8. 更新版本

```bash
cd /opt/leased-line-ledger-system
git pull
npm install
npm run build
sudo systemctl restart leased-line
```

## 9. 数据说明

运行后会自动创建：

```text
data/ledger.db
data/backups/
uploads/
```

这些是运行期数据，不会进入 Git。跨设备迁移时默认不复制数据库；需要数据时建议在新服务器重新导入 Excel。

管理员账号、密码哈希、Google Authenticator 密钥和登录会话也保存在 `data/ledger.db` 中。因此不同服务器默认需要单独初始化管理员。

### 自动备份

每次导入到达日清单、替换战客清单之前，以及每周一次（服务启动约 2 分钟后检查，距上次每周备份满 7 天即备份），系统把整个数据库压缩备份到 `data/backups/`，可以用环境变量 `BACKUP_DIR` 指定其他目录。每份约为数据库的 7%，按类别保留最近若干份：导入前 30 份、替换战客清单前 10 份、每周 12 份、手动 10 份。剩余空间不足数据库的 1.5 倍时不备份，导入仍会进行，页面会提示备份失败。

备份列表、立即备份和下载在“设置 → 备份与恢复”（右上角齿轮图标进入设置）。备份包含账号和 Google Authenticator 密钥，下载需要输入验证码，并记入安全日志。

导错文件时，在备份列表中点“回退”：选择回退“台账类数据”（台账、导入记录、变更记录、手工修改记录、预警标记、KPI 预计任务及其落地确认和进展）或“战客清单”，先看会撤销哪些导入和多少条记录，再输入验证码确认。回退前系统会先把当前数据备份为“回退前”，回退到它就能撤销这次回退。账号、安全日志、收入数据、KPI 目标、已发送的邮件记录不会被回退。回退不需要重启服务。

这些备份和数据库在同一块磁盘上，只能防误操作，防服务器故障请开启下面的异地备份。服务器或数据库文件损坏时，才需要用整份备份替换数据库：停止服务，解压后替换 `data/ledger.db`（同时删除旧的 `ledger.db-wal`、`ledger.db-shm`），再启动。整份替换会连同账号和安全日志一起回到备份时的状态：

```bash
sudo systemctl stop leased-line
cp data/ledger.db data/ledger-before-restore.db
gunzip -c data/backups/ledger-备份文件名.db.gz > data/ledger.db
rm -f data/ledger.db-wal data/ledger.db-shm
sudo systemctl start leased-line
```

### 异地备份

每天凌晨把一份备份加密后传到另一台服务器。对方服务器只需有 SSH 服务和足够的磁盘空间，本机需要 `openssh-client`（Ubuntu 默认已安装）。

在“设置 → 备份与恢复 → 异地备份”中：

1. 填写对方服务器的地址、SSH 端口、用户名（默认 `ledger-backup`）和保存目录，点“读取服务器指纹”。
2. 在对方服务器上执行页面给出的 `ssh-keygen -lf …` 命令，核对两边指纹一致后保存。**把页面显示的恢复密钥保存到这台服务器以外的地方**，没有它就打不开异地备份。
3. 在对方服务器上用 root 执行页面给出的授权命令。它建立专用用户，并只允许本系统的密钥传输文件。
4. 点“开启每日备份”，会先测试连接，然后立即上传第一份。

对方服务器或云平台安全组需要允许本机访问它的 SSH 端口，建议只放行本机 IP。连接设置、密钥和恢复密钥保存在 `data/offsite/`（可用环境变量 `OFFSITE_DIR` 指定其他目录），不在数据库和备份里。

本机损坏后，在新服务器上按本文部署好系统（不要启动服务），从对方服务器取回最新的 `.db.gz.enc` 文件，然后：

```bash
node scripts/restore-offsite-backup.mjs ledger-备份文件名.db.gz.enc
mkdir -p data
mv ledger-restored.db data/ledger.db
rm -f data/ledger.db-wal data/ledger.db-shm
sudo systemctl start leased-line
```

账号和 Google Authenticator 绑定随数据库一起恢复。异地备份只包含数据库，HTTPS 证书、systemd 环境变量和邮箱授权需要在新服务器上重新配置。

## 10. Agent Mail 邮件授权与抄送

同步代码后不能直接沿用 Windows 的邮箱授权。项目依赖包含腾讯官方 CLI，无需额外全局安装；需要在阿里云服务器上，以运行服务的同一用户及相同 HOME 环境完成一次 OAuth。

先检查实际运行用户：

```bash
sudo systemctl show leased-line -p User --value
```

若输出为空，表示使用仓库默认模板，由 root 运行。此时使用 `sudo -i` 后执行下面命令。若设为专用用户，应通过 `sudo -iu 实际用户名` 切换，勿混用不同用户的授权。

```bash
cd /opt/leased-line-ledger-system
npm ci
npm run build
npm run mail:login
npm run mail:status
```

执行登录后，复制 CLI 输出的完整授权链接，在自己电脑的浏览器中打开并完成授权；服务器无需图形浏览器。确认 `logged_in` 为 `true`。若登录失败或超时，先核查命令报错，不要连续重试。

使用同一服务用户编辑 `data/mail-settings.json`，示例仅展示格式，请替换为实际私有配置：

```json
{
  "defaultCc": ["copy@example.com"]
}
```

该文件在 Git 忽略目录中，需在新服务器单独配置；不要将本机 OAuth 凭据复制到服务器。设置文件权限后重启：

```bash
chmod 600 data/mail-settings.json
sudo systemctl restart leased-line
```

若服务提示未授权而终端已授权，检查 service 的 `User`、`HOME` 和运行环境是否与授权时一致。可通过 `sudo systemctl edit leased-line` 显式设置正确的 HOME，例如默认 root 用户为 `[Service]` 下的 `Environment=HOME=/root`，修改后执行 `sudo systemctl daemon-reload` 并重启。服务器需要能联网访问腾讯授权及邮件接口。

进入“运营中心 → 客户经理邮箱”重新配置客户经理收件邮箱（这些映射保存在本地数据库）。先预览，核对收件人及抄送后发送；“已提交发送”表示腾讯接受请求，实际投递情况以邮箱管理端为准。官方流程见 [Agent Mail CLI 接入文档](https://agent.qq.com/doc/cli-setup.md)。

## 11. 动态 IP 访问：设备证书端口

公司专线 IP 固定，继续用防火墙白名单访问 3443（用域名部署时改由系统的 `ALLOWED_IPS` 放行，见第 13 节；手机地址相应为 `https://域名:8443`）。IP 不固定的手机走单独的端口：该端口对外开放，但只接受持有本系统签发的设备证书的连接，没有证书连登录页都看不到；进入后仍需账号、密码和验证码。默认关闭，现有访问方式不受影响。

以下操作都在系统的 **设置 → 访问控制** 完成（右上角齿轮图标进入设置），需要从公司网络打开系统。创建证书机构、保存端口设置和签发证书时，都要再输入一次 Google Authenticator 验证码。

1. **创建证书机构（只做一次）。** 文件保存在 `certs/client/`（已排除 Git，可用环境变量 `CLIENT_CERT_DIR` 指定其他目录）。其中 `ca.key` 可以签发新设备证书，所以目录不能放在 OneDrive 等云同步文件夹内，系统会拒绝创建。请单独备份；丢失后需要重新创建，所有设备都要重新导入。
2. **开启端口。** 在“访问端口”打开开关，填端口（如 `8443`）和证书默认有效天数后保存。保存后立即生效，无需重启，服务重启后也会按保存的设置自动开启。端口启动失败时页面会提示原因，3443 不受影响。
3. **放行防火墙和云平台安全组。** 页面改不了防火墙，需要另外操作，见下方命令。
4. **下发证书。** 在“下发证书”填设备名并签发，下载 `.p12` 文件并记下导入密码。文件和密码都只出现一次，服务器不保存，丢失后只能吊销并重新签发。把文件和密码分两条渠道发给使用人，对方在 App 中导入后删除文件。每台手机单独签发，不要共用同一份证书；证书到期前需要重新签发并导入。
5. **吊销。** 手机丢失或人员离职时，在“已下发的证书”里点吊销，下一个请求起生效，无需重启。

防火墙命令：TCP `8443` 对所有来源开放；TCP `3443` 只放行公司专线 IP。

```bash
sudo ufw allow 8443/tcp
sudo ufw delete allow 3443/tcp
sudo ufw allow from <公司专线IP> to any port 3443 proto tcp
```

先确认公司专线能访问 3443、手机能访问 8443，再收紧规则，避免把自己挡在外面。如果已经放行 TCP `3001` 的 HTTP 跳转，它也应同样只对公司 IP 开放，或者关闭。

**系统内置的防护：** 这个端口只接受 TLS 1.3，手机需要 Android 10 或以上。每个 IP 最多同时 20 个连接、每分钟 120 个新连接，超出的连接直接断开，一分钟内自动恢复；握手超过 10 秒未完成也会断开。登录或验证码连续错 5 次，来自同一 IP 或同一张设备证书的尝试锁定 15 分钟，到时自动解除，其他来源不受影响。

**防火墙层限速（建议）：** 上面的限制在系统内部生效，来自大量不同 IP 的冲击需要防火墙和云平台的 DDoS 防护来挡。不要用 `ufw limit`：它在 30 秒内超过 6 个连接就封 IP，而手机打开一次页面就可能开 6 个连接。可以在 `/etc/ufw/before.rules` 的 `COMMIT` 之前加入下面这行，再执行 `sudo ufw reload`：

```text
-A ufw-before-input -p tcp --dport 8443 --syn -m hashlimit --hashlimit-above 240/min --hashlimit-burst 120 --hashlimit-mode srcip --hashlimit-name ledger8443 -j DROP
```

端口不是 8443 时相应修改。改完先用手机确认仍能正常访问。

**安全日志：** 在“设置 → 安全日志”可以查看登录成功和失败、锁定、设置页验证码错误、创建证书机构、端口设置、证书签发和吊销的记录，含时间、账号和来源（IP 或设备证书），保存在数据库 `security_log` 表，保留 180 天。不记录密码和验证码；账号不存在时不记录输入的账号名。握手阶段就被拒绝的连接和命令行操作不在其中。通过设备证书端口登录时不能查看。

**保持更新：** 这个端口对外开放后，TLS 层的漏洞发生在验证证书之前，请及时更新 Node.js 和系统安全补丁。手机请设置锁屏：登录状态保持 7 天，丢失后请立刻吊销证书。

**电脑浏览器使用证书（Windows）：** 为这台电脑单独签发一张证书，双击 `.p12` 文件，存储位置选“当前用户”，输入导入密码，不要勾选“标记此密钥为可导出”。证书存储**不要选“自动选择”**，选“将所有的证书都放入下列存储”，再选“个人”：放到“其他人”里浏览器找不到；自动选择还可能把证书机构装进受信任的根证书，那样这台电脑会信任它签发的任何网站证书。如果弹出“是否安装此根证书”，选“否”。完全关闭浏览器再打开，访问设备证书端口，在弹窗里选这张证书。v2.1.3 之前签发的证书在 Windows 上私钥无法使用（表现为 `ERR_BAD_SSL_CLIENT_AUTH_CERT`），需要吊销后重新签发；手机不受影响。

通过设备证书端口登录时，设置页只能查看，不能创建、签发或吊销。打不开页面时，可以在服务器项目目录下用命令行操作证书：

```bash
node server/scripts/client-cert.js init
node server/scripts/client-cert.js issue 张三手机 --days 180
node server/scripts/client-cert.js list
node server/scripts/client-cert.js revoke 张三手机
```

命令行签发的 `.p12` 文件保存在 `certs/client/issued/`，发出后请删除。

## 12. 填报端口：让填报链接在外网可用

填报链接默认和系统在同一个地址上，只有能访问 3443（或已装设备证书访问 8443）的人能打开。需要客户经理在外面用手机填写时，开启单独的填报端口。

这个端口对外开放，但上面只有填报页和它用到的接口：首页、登录页、台账、设置等一律返回 404，没有有效链接看不到任何数据。数据仍然只凭链接里的口令访问，所以链接本身要保管好，有效期尽量短。

1. **开启端口。** 从公司网络打开系统，进入 **设置 → 访问控制 → 填报端口**，打开开关，填端口（如 `9443`）和对外填报地址（客户经理在外网能访问到的地址，如 `https://公网IP:9443`，后面不带路径），输入验证码保存。立即生效，无需重启；服务重启后按保存的设置自动开启。启动失败时页面会提示原因，3443 不受影响。开启后，系统本身的地址（3443，以及设备证书端口）不再响应填报链接和填报接口，填报只能通过这个端口；之前用系统地址发出的链接需要重新生成。关闭后恢复原样。用域名部署时不需要这个端口，见第 13 节。
2. **放行防火墙和云平台安全组。** 页面改不了防火墙：

   ```bash
   sudo ufw allow 9443/tcp
   ```

   云平台安全组同样放行 TCP `9443`。端口不是 9443 时相应修改。3443 的白名单不变。
3. **验证。** 生成一条填报链接，用手机流量（不连公司网络）打开，应能看到填报页；再把地址改成 `https://公网IP:9443/`，应显示 Not found。
4. **关闭。** 在同一处关掉开关并保存，外网立即打不开；公司网络内仍可通过系统地址使用填报链接。之后可以把防火墙规则也删掉：`sudo ufw delete allow 9443/tcp`。

填报端口与主端口使用同一张 HTTPS 证书。证书是自签名的话，客户经理的手机浏览器第一次打开会有安全提示，需要点“继续访问”；想去掉提示，需要给对外地址配置受信任的证书。

## 13. 用域名访问：放在 Nginx（宝塔面板）反向代理后面

宝塔面板只需要做三件事：建站点、申请证书、加一条反向代理把所有请求转到 `https://127.0.0.1:3443`。谁能访问什么由系统自己判断。

在 systemd 服务的覆盖文件里加：

```ini
Environment=TRUST_PROXY=loopback
Environment=ALLOWED_IPS=公司专线IP
Environment=ACME_WEBROOT=/www/wwwroot/域名
```

1. **`TRUST_PROXY=loopback`**：经过 Nginx 后系统看到的连接都来自 `127.0.0.1`，加上它系统才会改用代理传来的 `X-Real-IP`，登录锁定、安全日志和限流都按真实 IP。只有来自本机的连接才采用这个头，外部伪造的会被忽略。Nginx 必须用 `proxy_set_header X-Real-IP $remote_addr;` 覆盖它（宝塔的反向代理默认就有）。
2. **`ALLOWED_IPS`**：公司的出口 IP，可写多个和网段，用逗号分隔，例如 `203.0.113.7,198.51.100.0/24`。设置后：
   - 列表里的地址照常使用整个系统；
   - 其他地址只能打开填报链接：`/fill/口令`、`/api/fill/…` 和页面用到的 `/assets/…` 交给只含填报页的那套程序处理（和填报端口是同一套，访问不到台账和设置），每个 IP 同时最多 20 个请求、每分钟最多 300 个，超出返回 429；
   - 其他地址访问其余任何路径都返回 403“仅允许公司网络访问”；
   - 通过设备证书端口（如 8443）的连接不受这个限制，那里靠设备证书把关；
   - 不设置时一切照旧。写错格式时服务不会启动，日志里会指出哪一项不对。
3. **`ACME_WEBROOT`**：宝塔申请或续期 Let's Encrypt 证书（文件验证）时，验证文件写在站点目录下，但请求会被反向代理转给系统。设置为站点目录后，系统会直接返回 `/.well-known/acme-challenge/` 下的验证文件，任何来源都能访问，其他文件一律不返回。
4. 填报端口保持关闭。填报链接会用系统地址生成，如 `https://域名/fill/…`。如果打开了填报端口，填报只能走那个端口，域名下的 `/fill/` 会被拒绝。
5. 3443 不要对外开放，只让 Nginx 访问。设备证书端口要在握手时核对设备证书，不能经过 Nginx，继续直接对外（如 `https://域名:8443`）。
6. **域名开了 Cloudflare 代理（橙色云）时**，把第 1 条改为 `TRUST_PROXY=cloudflare`。这时 Nginx 看到的是 Cloudflare 的地址，系统会在确认它属于 Cloudflare 公布的 IP 段（https://www.cloudflare.com/ips/ ，已内置）后，改用 Cloudflare 传来的 `CF-Connecting-IP`。绕过 Cloudflare 直接连服务器的人伪造这个头无效，仍按其真实 IP 判断。Cloudflare 会截断设备证书，所以设备证书端口不能经过它：给 App 单独用一个“仅 DNS”（灰色云）的子域名，如 `https://app.域名:8443`，并让证书同时包含这个子域名。不想暴露服务器 IP 时，可以关闭设备证书端口和 `ALLOWED_IPS`，改由 Cloudflare Access（Zero Trust）在前面验证使用人邮箱，`/fill`、`/api/fill`、`/assets`、`/.well-known/acme-challenge` 设为绕过；云平台安全组的 80、443 只放行 Cloudflare 的 IP 段，并设 `HOST=127.0.0.1`。

配好后，用公司网络登录一次，在“设置 → 安全日志”里应看到真实 IP。再用手机流量打开 `https://域名/`，应显示“仅允许公司网络访问”，而填报链接能正常打开。
