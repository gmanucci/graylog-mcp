# Privacy policy

This policy covers the "Multi-Instance Logs for Graylog" plugin and its MCP server. Last updated: 30 December 2026.

**The authors of this plugin receive no data from it.** It has no telemetry, analytics or server of its own.

- **What it handles:** the Graylog URLs, descriptions and API tokens you configure, the searches made through it, and the logs and system information Graylog returns. Logs may contain personal data.
- **Where it runs:** on your computer. It connects only to the Graylog servers you configure, and sends each API token only to its own server.
- **What your AI assistant sees:** tool results, including log content, go to the AI application that runs the plugin, and from there to its provider, such as Anthropic. The provider's privacy terms apply. API tokens are never part of tool results.
- **What it stores:** the plugin option for the API token is kept by Claude Code in its credential store. Instances added with the `add` command are kept in `~/.config/graylog-mcp/config.json`, readable only by your user account. The plugin does not store searches, logs or results. Your AI application and your Graylog server may keep their own records.
- **How to delete it:** uninstall the plugin, delete that file, and delete the API tokens in Graylog.

To limit what can be read, use a token of a Graylog user who has access only to the streams needed.

Questions: open an issue at https://github.com/gmanucci/graylog-mcp/issues. Do not include logs or tokens.
