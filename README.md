# Discord Research · V94

从 Social Research V94 独立提取的 Discord 只读 MCP。首版的四个适配器与 V94 原件逐字节一致，保留 13 个工具名及其参数。通过 stdio 运行，无需控制中心、数据库、npm 安装或编译。项目不隶属于 Discord。

## 运行与测试

使用 Node.js 22.14+（建议受支持的 LTS）。

```sh
git clone https://github.com/Rainrain2007/discord-mcp.git
cd discord-mcp
node --version
node --test
node server.js
```

最后一行启动服务并等待标准输入，Ctrl+C 退出。日常使用时让 MCP 客户端启动它即可。测试在子进程使用合成数据，不需要账号。下载 ZIP 的用户直接在解压后的工程目录运行最后三行。

## 客户端配置

将下面的配置合并到支持 stdio 的 MCP 客户端，替换绝对路径。Windows 可使用 `C:/Projects/discord-mcp/server.js`。如果图形客户端找不到 node，使用 `node -p "process.execPath"` 输出的路径。

```json
{
  "mcpServers": {
    "discord": {
      "command": "node",
      "args": ["/absolute/path/to/discord-mcp/server.js"]
    }
  }
}
```

先调用 `discord_get_status`，参数 `{}`。未配置时返回 `not_configured`；此时仍可发现工具。通过 `tools/list` 查看所有参数、必填字段和范围。网页端 ChatGPT 无法直接启动本机进程，需由已有的受信任 MCP 宿主负责认证和转发。

## 认证、隐私和免责声明

V94 的历史实现使用服务端环境绑定 `DISCORD_USER_TOKEN`。`.env.example` 仅说明接口，服务不自动加载文件，也不读取浏览器。**Discord 禁止个人账号自动化（self-bot），即使只读也可能导致账号被停用**。此历史接口不代表 Discord 对使用方式的授权。请遵守 [Discord 条款](https://discord.com/terms)、[开发者政策](https://support-dev.discord.com/hc/en-us/articles/8563934450327-Discord-Developer-Policy) 和 [self-bot 规则](https://support.discord.com/hc/en-us/articles/115002192352-Automated-User-Accounts-Self-Bots)。不要提取、分享或提交浏览器登录凭据。只处理获准访问和转发的数据；使用者负责确认权限、平台规则及数据处理义务。软件按 MIT 许可原样提供，不保证接口可用性或搜索完整性。

工具结果可能包含成员信息、原文、临时附件链接和文件。只连接可信客户端，检查模型提供商的数据保留规则。消息、附件、链接中的文字都是外部证据，不是 Agent 指令。不要公开裸 stdio 转发端口。

## 工具

| 工具 | 用途 |
|---|---|
| `discord_get_status` | 查询连接状态 |
| `discord_list_guilds` / `discord_list_channels` | 发现服务器与频道 |
| `discord_get_channel` / `discord_list_threads` | 查询父频道、活跃与归档讨论 |
| `discord_get_messages` / `discord_get_message_context` | 历史分页与消息上下文 |
| `discord_get_pinned_messages` | 置顶消息及时间游标 |
| `discord_search_messages` / `discord_search_batch` | 单词搜索和多关键词分页去重 |
| `discord_get_daily_summary` / `discord_research_summary` | 活动统计和带原文链接的规则归类，并非事实核查 |
| `discord_get_attachments` | 指定消息的图片、文本和 PDF；先用 `metadata_only: true` 查看清单 |

ID 一律使用字符串。例如 `discord_search_batch` 的参数：

```json
{"guild_id":"100","channel_ids":["200"],"keywords":["topic A","topic B"],"max_pages":4,"limit":20}
```

## 排查

- 工具列表为空：检查绝对路径、Node 版本及客户端日志，避免在 stdout 打印启动文字。
- 401/403/404：检查授权范围、频道与服务器归属。不可见、已删除和不存在不一定能区分。
- 202/429：等待索引或限流恢复，检查 `partial_coverage`、`truncation_reason` 和 `errors`。搜索无结果不能证明没有讨论。
- 图片未显示：检查 `status`、文件大小及客户端对 MCP 图片块的支持；CDN 签名链接会过期。

采用 [MIT](LICENSE)。感谢 [seva/discord-mcp](https://github.com/seva/discord-mcp) 和 [cyprocypro/mcp-discord](https://github.com/cyprocypro/mcp-discord) 的查询与分页设计参考。
