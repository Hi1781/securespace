# rk3528 —— 房间地址簿

跑在 RK3528A（aarch64）上的极简服务，给 SecureSpace 提供"房间号 → 当前信令地址"的映射。

只做三件事：记录某房间当前的信令节点地址、下发地址、处理接管竞争（同一个房间被两台机器同时发起时，按版本号裁决谁生效）。不转发消息、不接触口令原文、不保存聊天内容。

## 目录

```
rk3528/
  main.go              服务源码（Go，单文件）
  go.mod
  rkdiscover.service   systemd unit，带沙箱约束
  bin/                 编译好的产物，不用自己编
    rkdiscover-linux-arm64
    rkdiscover_0.1.0_arm64.deb
    SHA256SUMS
```

## 接口

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/health` | 存活探测 |
| GET | `/discover?roomId=` | 查某房间当前的信令地址 |
| POST | `/register` | 登记房间 → 节点地址，带 TTL 与版本号 |
| POST | `/heartbeat` | 续期，防止过期下架 |
| POST | `/report-offline` | 主动上报节点掉线，让其他成员尽快改连 |

默认监听 `8080`，数据落在 `/var/lib/rkdiscover/rooms.json`，写盘带 5 秒防抖，避免频繁擦写 eMMC。

环境变量：

| 变量 | 默认 |
|---|---|
| `RK_PORT` | `8080` |
| `RK_DB` | `/var/lib/rkdiscover/rooms.json` |

## 装到板子上

`bin/rkdiscover-linux-arm64` 是静态链接的 aarch64 单文件，不依赖 glibc 版本，RK3528A 上直接跑。先校一下校验和：

```bash
sha256sum -c bin/SHA256SUMS
```

**方式一：deb 包**

```bash
sudo dpkg -i bin/rkdiscover_0.1.0_arm64.deb
sudo systemctl enable --now rkdiscover
curl -s http://127.0.0.1:8080/health
```

**方式二：单文件 + systemd**

```bash
sudo install -m 0755 bin/rkdiscover-linux-arm64 /usr/local/bin/rkdiscover
sudo install -m 0644 rkdiscover.service /etc/systemd/system/rkdiscover.service
sudo mkdir -p /var/lib/rkdiscover
sudo systemctl daemon-reload
sudo systemctl enable --now rkdiscover
sudo systemctl status rkdiscover --no-pager
```

`rkdiscover.service` 已经带了沙箱约束：`ProtectSystem=strict`、只允许写 `/var/lib/rkdiscover`、`NoNewPrivileges`。板子上没有别的服务要迁就的话，不用放宽。

## 从源码重编

不需要交叉编译工具链，Go 自己就是。

```bash
GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/rkdiscover-linux-arm64 .
```

产物 5MB 左右，扔进板子任意目录都能运行。

## 对外暴露

板子在内网，外面要用 https。两条常见路子：

**Cloudflare Tunnel**（不用公网 IP，板子主动外联）

```bash
cloudflared tunnel --url http://127.0.0.1:8080
```

拿到 `https://xxx.trycloudflare.com` 之后，在 SecureSpace 设置面板「地址簿服务」里填这个域名，前端会自动拼 `/register`、`/discover`、`/heartbeat`。

**Nginx 反代**（有公网 IP 或已在做端口映射）

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
}
```

服务本身带 CORS 头，跨域直接可用，不用额外配。

## 注意

- 这是个**单点**。它挂了，新房间找不到地址，已经连上的会议不受影响。
- `rooms.json` 里只有房间号、节点地址、口令哈希。备份它不会泄露口令。
- 别把它直接开在公网 8080 明文端口上——地址簿的传输本身没有加密，套一层 https 是必须的。
