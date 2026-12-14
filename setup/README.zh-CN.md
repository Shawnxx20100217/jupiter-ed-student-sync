# 用自己的账户启用云端规划和滴答清单

先按[采集安装说明](../docs/INSTALL.zh-CN.md)创建自己的 **Private** 仓库，完成第一次 Jupiter 读取。看到 **Snapshot verified** 后开启定时采集，并在支持校历的学校开启校历读取。下列操作都在自己的私有仓库和本人账户中完成。规划器每小时自动运行，平时可以合上电脑。

## 1. 选择自己的反馈清单

在 [TickTick 网页](https://ticktick.com/) 新建一个私人、空白的**清单**，取名“学习规划反馈”。打开它，复制浏览器地址中 `#p/` 后的清单 ID。如地址还带有斜线或参数，仅复制该段 ID。授权向导所用账户、你的 ChatGPT 连接的 TickTick 账户和该清单须一致。本版连接 TickTick 国际版 Open API。

在**自己的仓库**打开 **Settings → Secrets and variables → Actions → Secrets → New repository secret**。新建名为 `STUDENT_PROFILE` 的 Secret，将下方示例改成你本人的实际设置。

```json
{
  "ticktickAnchorId": "REPLACE_WITH_YOUR_PRIVATE_LIST_ID",
  "timezone": "Asia/Shanghai",
  "dailyMinutes": [40, 50, 40, 45, 25, 30, 60],
  "dayEnd": "21:30",
  "timetable": "周四放学后参加社团，晚上九点半结束学习。",
  "enableSAT": false,
  "enableTOEFL": false
}
```

`timezone` 要与 `JUPITER_CONFIG` 中的时区完全一致，否则发布会报 `school_profile_timezone_conflict`。把 `STUDENT_PROFILE` 的时区改回学校快照使用的值，保存后重新部署，再运行 **Student publish**。

`dailyMinutes` 从**周日**到周六，共七个数字，写每天可以用于这些学习任务的总分钟数。允许填 0。备考开关按需设为 `true`。托福还可填写 `"toeflStartSet": 4`、`"toeflCompleted": ["4:R"]`、`"toeflSectionOrder": ["R","L","S","W"]` 来指定起始套数、实际完成记录及训练顺序。每人自行确认起点。后续修改个人课表或备考设置，请保存新的 Secret，再次运行下文的部署流程。

## 2. 授权本人的 TickTick

如果已有本人授权、可读写任务的 TickTick **Open API** 令牌，把它保存为本仓库的 Secret `TICKTICK_TOKEN`。否则使用以下一次性授权助手。个人电脑只在第一次安装时使用。

1. 装好 [Node.js](https://nodejs.org/)（22 或更高版本）和 [GitHub CLI](https://cli.github.com/)，在终端运行 `gh auth login`，登录管理该私有仓库的账户。
2. 登录 [TickTick 开发者中心](https://developer.ticktick.com/manage)，在 **Manage Apps** 新建本人的应用。在应用设置里填写回调地址 **http://127.0.0.1:8765/callback**，保存。页面提供的 Client ID 和 Client Secret 只在第 4 步填入本机窗口。
3. 从自己的私有仓库下载解压代码，或在本机克隆它。在包含 `setup/` 的仓库目录运行以下命令，把最后一项替换成自己的 GitHub 用户名和私有仓库名。

   ```sh
   node setup/authorize-ticktick.mjs YOUR_GITHUB_NAME/YOUR_PRIVATE_REPO
   ```

4. 打开终端显示的 `127.0.0.1` 链接，输入上一步的客户端凭据，再到 TickTick 官方网页授权读写。助手在本机交换令牌，直接把令牌保存到第 3 步指定的私有仓库。页面提示保存成功后即可关闭。自己的 ChatGPT 连接 TickTick 另在 ChatGPT 的应用设置中完成。

## 3. 启用自己的云端规划器

使用本人的 Cloudflare 账户，在 **Workers & Pages** 确认 Workers 套餐为 **Free**。在 GitHub 账户的账单设置确认 Actions 免费额度耗尽后会停止使用，例如无有效付款方式，或已启用能阻止超额消费的预算；单纯的通知预算不足以限制支出。该程序不会替你更改套餐或账单设置。[Cloudflare AI 费用说明](https://developers.cloudflare.com/workers-ai/platform/pricing/) · [GitHub Actions 费用说明](https://docs.github.com/en/billing/concepts/product-billing/github-actions)

在同一私有仓库添加以下两个 **repository secrets**。

| 名称 | 在哪里取得 |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | 自己的 Cloudflare 控制台，在目标免费账户中复制 Account ID。 |
| `CLOUDFLARE_API_TOKEN` | 在 [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens) 选择 **Edit Cloudflare Workers** 模板，仅授权目标免费账户，并设置适当的有效期。如账户需要开通 Workers 或同意 Workers AI 使用条款，先在自己的控制台完成。[Workers 权限](https://developers.cloudflare.com/workers/authorization/workers/) |

打开自己仓库的 **Actions → Deploy student planner → Run workflow**，选择默认分支。亲自确认两项费用条件后勾选并运行。等待 **Install own private instance** 成功。该步骤用专属的仓库编号命名 Worker；同一私有副本可以重新部署。费用条件未勾选会跳过部署；跳过不会启用云端规划。令牌过期时可使用新的部署令牌重新部署。

滴答里会出现“学习安排”“学校作业来源”“学校校历”（及你选择的 SAT、TOEFL），名称后缀是本次安装的个人标记。以后在**学习安排**里看哪天要做什么，在原先新建的**学习规划反馈**清单接收聊天反馈。请勿勾选或删除“学习规划器设置（请保留）”。它记录了本次安装的仓库编号和清单编号，即使清单改名，系统仍能按编号找到它们。

## 4. 看到第一次真实计划

接着做[同学安装指南第 3 步，发布学校作业](../docs/CLASSMATES.zh-CN.md#3-发布学校作业)。确认 **Student publish** 输出 `"ready":true`，再等下一轮排程，到“学习安排”核对具体任务。想通过聊天更新进度时，再按[反馈说明](../docs/FEEDBACK.zh-CN.md)连接 ChatGPT。

如果成绩、课表或令牌有变化，个人数据保存在自己的账户里。需要暂停时独立关闭自己的规划 Worker 定时触发和来源发布。只停止网站采集并不会同时停止其他两个步骤。若撤销 TickTick 授权，规划和发布都会失去本人的滴答访问权限。
