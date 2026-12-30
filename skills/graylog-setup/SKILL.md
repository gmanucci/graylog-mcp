---
name: graylog-setup
description: Add, change, test or remove Graylog instances for the Graylog MCP server. Use when the user wants to connect to a Graylog server, when no instance is configured, or when a token is rejected.
---

# Setting up Graylog instances

Never ask the user to paste an API token into the chat, and never read the configuration file, which holds tokens. The user enters tokens themselves in their own terminal.

1. Find out a short name (`prod`, `staging`), the Graylog web URL, and what the instance holds.
2. Tell the user how to create a token: in Graylog, open the user menu, *Edit profile*, *Edit tokens*. A dedicated user with the Reader role and access to only the needed streams is best.
3. For the first, main server the user can run `/plugin configure graylog-multi@graylog-mcp` and enter the URL and token there. It then appears as `main`. For further servers, a private CA or a custom name, use step 4.
4. Give the user this command, filled in, to run in a separate terminal. It prompts for the token without echoing it, then tests the connection:

   ```
   node "${CLAUDE_PLUGIN_ROOT}/dist/graylog-mcp.js" add <name> --url <url> --description "<what it holds>"
   ```

   Useful options: `--default` makes it the default, `--ca-file <path>` trusts a private CA, `--token-env <VAR>` reads the token from an environment variable instead of storing it.
5. When the user is done, call `list_instances` with `check: true`. Servers added with the command work without a restart; changed plugin options need a restart of Claude Code.

The same program has the commands `list`, `test [name]`, `default <name>` and `remove <name>`, which you may run yourself.
