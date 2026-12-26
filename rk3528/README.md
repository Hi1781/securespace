# rkdiscover · 房间地址簿（RK3528A）

小型 HTTP 服务，解决一个很实际的问题：**信令节点地址会变，但邀请链接里的人不知道新地址。**

一台长期在线的 RK3528A 板子跑这个服务，大家进门之前先问它一句「房间 `#abc123` 现在的信令在哪」，就知道该连哪里。

## 为什么不是简单的 key-value

两个节点同时上线抢同一个房间号时，谁的地址算数？如果只是「后写覆盖」，两条心跳交错就可能来回抖。

所以每次注册都带一个**服务端单调递增的版本号**：写入方必须带上自己看到的版本，服务端只在版本匹配时接受，否则返回当前版本让对方重读。这样并发抢注不会互相覆盖，最终收敛到一个确定结果。

房间口令只存哈希，服务端拿不到能用来进房的凭据。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 存活检查，返回 `{"ok":true}` |
| GET | `/discover?room=xxx` | 查房间当前节点地址与版本 |
| POST | `/register` | 注册或更新，带 `room` `node` `version` `pwdHash` |
| POST | `/heartbeat` | 续命，超时未心跳会被判离线 |
| POST | `/report-offline` | 主动报告离线 |

全部带 CORS，前端可以直接 `fetch`。

## 部署

```bash
# 直接装 deb（推荐）
dpkg -i bin/rkdiscover_0.1.0_arm64.deb
systemctl enable --now rkdiscover

# 或者手动跑二进制
RK_PORT=8080 RK_DB=/var/lib/rkdiscover/rooms.json ./bin/rkdiscover-linux-arm64
```

验证：

```bash
curl http://127.0.0.1:8080/health
```

环境变量：

- `RK_PORT`：监听端口，默认 `8080`
- `RK_DB`：数据文件，默认 `/var/lib/rkdiscover/rooms.json`

## systemd

`rkdiscover.service` 已经关掉了一堆用不上的权限（`ProtectSystem=strict`、`ProtectHome=true`、`NoNewPrivileges=true`），只放开 `/var/lib/rkdiscover` 一个可写目录。

## 校验

```bash
cd bin && sha256sum -c SHA256SUMS
```
