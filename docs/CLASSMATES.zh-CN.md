# 同学安装指南｜把 Jupiter 作业分天排进 TickTick

周五交的作文，可以周三写初稿，周四再修改。装好后，打开 TickTick 的 **「学习安排」** 看今天做哪一段，到 **「学校作业来源」** 查老师布置了什么。截止时间以 Jupiter 为准，作业仍需自己提交。

[先看虚构作业演示](../README.md#先看作业改期和校历公告) · [只读取学校记录](INSTALL.zh-CN.md) · [装好后没看到任务](#没看到学习安排怎么办)

## 开始前

- 准备自己的 Jupiter 学生账号、GitHub、[TickTick 国际版](https://ticktick.com/) 和 Cloudflare Workers Free。只有用聊天反馈进度时才需要 ChatGPT。
- 首次配置建议用电脑和 Node.js 24。使用 TickTick 授权助手还需要 GitHub CLI。装好后，云端会按设定的时段读取作业，电脑可以关机。
- 先确认学校允许自动读取，并了解[学业数据会存在哪里](#数据在哪里)。不同学校的页面可能有差异，独立学生账号的首次真实部署[仍待验证](SUPPORT.zh-CN.md#首次部署和运行的实际边界)。

## 1. 创建自己的私有副本，连接学校

已有副本请先看[旧版更新说明](INSTALL.zh-CN.md#已经用过旧版模板)。模板更新不会自动同步。保留自己的配置、密钥和 `sync-state` 分支，已初始化的副本继续选 `read`。

1. 打开[模板首页](https://github.com/Shawnxx20100217/jupiter-ed-student-sync)，选 **Use this template → Create a new repository**。选自己的账号和 **Private**，不勾选 **Include all branches**。确认新仓库名旁有 **Private** 后，接下来的操作都在这个副本里做。
2. 按[学校账号安装指南](INSTALL.zh-CN.md#2-填入-5-个-secrets)填写 5 个 **Secrets**，另行备份加密密钥。首次运行 **Actions → Student read → Run workflow** 时选 `initialize`，勾选确认框，保留 `manual`。
3. 在 **Summary** 找到 **Snapshot verified**，核对课程数和作业记录数。按[本地查看步骤](INSTALL.zh-CN.md#4-查看自己的作业明细)抽查一项作业，对照 Jupiter 确认课程、标题和日期。
4. 打开 **Settings → Secrets and variables → Actions → Variables → New repository variable**，把 `SYNC_ENABLED` 设为 `true`，开启定时读取。学校有 Calendar 页面时，可另加 `CALENDAR_READ_ENABLED`，值为 `true`。

## 2. 启用个人云端规划器

跟着[授权和部署指南](../setup/README.zh-CN.md)完成前 3 步，再回来发布学校作业。

- 在 TickTick 新建一个空白的私人任务清单，建议取名「学习规划反馈」。用同一个账号授权。
- `STUDENT_PROFILE` 和 `JUPITER_CONFIG` 里的 `timezone` 要完全一致。每天可用的分钟数从**周日**填到周六。只想安排学校作业时，保持 SAT 和 TOEFL 关闭。
- 核对 Workers Free 和 GitHub Actions 超额支出限制后，从默认分支运行 **Deploy student planner**。免费额度用完时，处理可能延迟。

确认 **Install own private instance** 成功。TickTick 应出现后缀相同的「学习安排」「学校作业来源」和「学校校历」。保留反馈清单里的「学习规划器设置（请保留）」。

## 3. 发布学校作业

1. 回到第 1 步的 **Variables**，新增 `PLANNER_SYNC_ENABLED`，值为 `true`。密码、密钥和令牌只放在 **Secrets**。
2. 在 **Actions → Student publish → Run workflow** 发布已核对的快照。打开本次运行的 **publish → Publish verified school sources**，看最后一行输出。
3. 看到 **`"ready":true`** 后，在「学校作业来源」找一项熟悉的作业。这里也有已评分的历史记录。请勿勾选或删除来源记录和「学习规划同步状态」，平时在「学习安排」勾选完成。

以后默认分支的 **Student read** 成功后会触发发布。云端规划器[每小时检查一次](../planner/wrangler.jsonc)。以北京时间为例，检查时间是每小时的第 17 分钟。18:25 发布完，下次计划检查是 19:17。任务多时可能分几轮处理。

## 4. 核对第一份学习安排

规划器会检查**今天和接下来 7 天内到期**的作业。挑一项还没做完、需要课后完成的作业，等发布后的下一轮排程结束，在「学习安排」里找对应的标题，例如「英语作文 · 第1段（初排 30 分钟）」。任务日期是建议你做这一段的日子，原截止日期保留在来源记录里。

昨天没做完的任务，规划器可以顺延到今天。它只顺延自己创建且仍待办的任务，会跳过已评分、已完成或你手动改过日期的项目。

**想用聊天反馈进度？** 在 ChatGPT 连接同一个 TickTick 账号，按[反馈说明](FEEDBACK.zh-CN.md)填好清单名和时区，再发到常用对话。比如说“英语作文整篇写了一半，这周五全天没空”。“已收到”表示反馈已保存。等云端处理后，到「学习安排」看新日期。标题里的“初排”会保留，最新预计用时看任务备注中的 `minutes`。

## 没看到学习安排怎么办

先查 GitHub 的读取和发布记录。发布完成后，到 Cloudflare 的 **Workers & Pages** 选择部署日志里的 `student-planner-仓库编号`，在 [Observability](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#view-logs-from-the-dashboard) 查看最近一轮日志。

| 看到的提示 | 下一步 |
| --- | --- |
| 读取显示 **Read skipped** | 本轮没有新快照。查看[跳过原因](INSTALL.zh-CN.md#遇到卡点)，等待下一个允许读取的时段。 |
| 发布显示 **Skipped** | 确认使用私有副本，且 `PLANNER_SYNC_ENABLED` 放在 **Variables** 中，值为 `true`。 |
| 发布显示 `"ready":false`，或规划器提示 `planner_input_catalog_not_ready` | 规划器还没拿到完整记录。即使发布显示绿色，也要核对 `ready`。等待下一次自动发布，或等本轮结束后再运行 **Student publish**。 |
| `school_snapshot_missing_or_stale` 或 `planner_input_catalog_stale` | 检查上次成功读取的时间。快照超过 24 小时后，要先成功读取，再发布。 |
| `no_eligible_changes` | 本轮没有可新建或调整的任务。检查截止日期是否可靠且在规划范围内，以及作业是否已评分或仅限课堂。老师明确要求课后做、系统难以判断时，可按[反馈说明](FEEDBACK.zh-CN.md)确认具体作业。 |
| `needs_evidence` | 核对作业要求和截止日期，再检查截止前几天还有多少可用分钟。 |

## 数据在哪里

GitHub 私有仓库保存加密快照。开启发布后，TickTick 会保存课程、作业记录（可能含成绩）、校历、反馈和学习安排。Cloudflare 规划器读取这些清单，用 Workers AI 处理排程所需的信息。求助时只提供步骤名和错误码，别发账号、密钥、成绩截图或完整日志。

要暂停全部自动运行，把 `SYNC_ENABLED` 和 `PLANNER_SYNC_ENABLED` 都改为 `false`，再[移除规划器的定时触发器](https://developers.cloudflare.com/workers/configuration/cron-triggers/#remove-a-cron-trigger)。如果还装了[可选补采器](../optional/cloudflare/README.md)，也要单独暂停它。
