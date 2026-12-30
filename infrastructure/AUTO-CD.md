# Auto-CD Runbook (`infrastructure/auto-cd.sh`)

仓库版 Auto-CD 脚本位于 [`infrastructure/auto-cd.sh`](./auto-cd.sh)，与 GCP VM 现行 `~/auto-cd.sh` 行为保持一致，并新增 `flock -n` 单实例锁以防止 5 分钟 cron 在构建耗时超过 5 分钟时重入并发 `docker compose build`。

## 行为约定

| 项目 | 默认路径 / 行为 |
|---|---|
| 锁文件 | `~/auto-cd.lock`（`flock -n`，拿不到锁直接记日志 `Skip: another auto-cd instance holds ...` 并以退出码 `0` 退出） |
| 已部署标记 | `~/auto-cd-deployed`（仅当内容 `!= origin/main` 时触发部署；仅当 `docker compose up -d --build` 成功后才写入新 SHA） |
| 构建前清理 | 每次部署构建前执行 `sudo docker builder prune -f`，避免 VM 磁盘被 BuildKit 缓存打满 |
| 失败重试 | `compose` 失败时不写标记文件，日志记录 `Deploy FAILED for <sha>, will retry next cycle`，下一轮 5 分钟 cron 自动重试 |
| 日志文件 | `~/auto-cd.log` |
| 构建服务 | `api web worker`（`api` 容器启动命令自带 `pnpm --filter @tokusatsu/db migrate:deploy`） |

## VM 同步命令

在 GCP VM 上执行（先备份旧脚本以便回滚，再拷贝仓库版并确保执行权限与 5 分钟 crontab）：

```bash
# 1. 备份现行脚本（K19 回滚锚点）
[ -f ~/auto-cd.sh ] && cp ~/auto-cd.sh ~/auto-cd.sh.bak.$(date +%Y%m%d%H%M%S)

# 2. 拷贝仓库版到 VM 机外路径并加执行权限
cp ~/tokusatsu-monitoring-platform/infrastructure/auto-cd.sh ~/auto-cd.sh
chmod +x ~/auto-cd.sh

# 3. 语法校验
bash -n ~/auto-cd.sh

# 4. 确认 crontab 保持每 5 分钟执行一次
crontab -l 2>/dev/null | grep "auto-cd.sh" || \
  (crontab -l 2>/dev/null | grep -v "auto-cd.sh"; echo "*/5 * * * * /bin/bash ~/auto-cd.sh") | crontab -
crontab -l | grep "auto-cd.sh"
```

## 单实例锁自检（可选）

```bash
# 在终端 1 占锁 10 秒，同时触发一次 auto-cd.sh，应立即退出并在日志中记录 Skip
flock ~/auto-cd.lock sleep 10 &
/bin/bash ~/auto-cd.sh
tail -n 5 ~/auto-cd.log
wait
```

## 回滚方式（K19）

```bash
# 恢复同步前的备份脚本
ls -lt ~/auto-cd.sh.bak.*
cp ~/auto-cd.sh.bak.<timestamp> ~/auto-cd.sh
chmod +x ~/auto-cd.sh
```

> 如需强制触发重部署，可删除或改写 `~/auto-cd-deployed`；如确认无正在运行的构建但残留锁文件，无需删除 `~/auto-cd.lock`（`flock` 锁由内核随进程退出自动释放）。
