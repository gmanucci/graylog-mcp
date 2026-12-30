# Multi-Instance Logs for Graylog

A Claude Code plugin and MCP server that lets AI assistants search and analyse logs in **one or many Graylog servers**, using Graylog API tokens. It is read-only: no tool changes anything in Graylog.

Tested with Graylog 5.2, 6.3 and 7.0. It needs Node.js 20 or newer.

This is an independent project. It is not made, endorsed or supported by Graylog, Inc.; "Graylog" is their trademark and is used only to say what the plugin works with.

> Graylog 7 includes its own MCP endpoint. This project is for older versions, and for working with several servers at once.

## Examples

- "What went wrong in the checkout service in the last hour?" finds the errors, shows when they began and quotes typical messages.
- "Compare HTTP 5xx errors per hour between prod and staging since yesterday." runs the same count on both servers.
- "Which alerts fired today, and what rule triggered them?" lists events with their definitions.
- "Is Graylog healthy, and is any input missing?" checks nodes, the search cluster, notifications and inputs.

To try these without a Graylog server, start the [demo](demo/README.md), which has sample data.

## Install

### Claude Code

```
/plugin marketplace add gmanucci/graylog-mcp
/plugin install graylog-multi@graylog-mcp
/plugin configure graylog-multi@graylog-mcp
```

The last command asks for the URL and API token of your main server, and keeps the token in Claude Code's credential store. The server appears to the AI as `main`. Add more as described below, or ask Claude to "set up another Graylog instance".

### Other MCP clients

Clone the repository. The bundled `dist/graylog-mcp.js` needs no `npm install`.

```json
{
  "mcpServers": {
    "graylog": {
      "command": "node",
      "args": ["/path/to/graylog-mcp/dist/graylog-mcp.js"]
    }
  }
}
```

## Configure instances

Create a token in Graylog under *user menu → Edit profile → Edit tokens*. Prefer a dedicated user with the Reader role and access to only the streams the AI should see: the token has all the permissions of its user.

```sh
node dist/graylog-mcp.js add prod    --url https://graylog.example.com --description "Production, EU" --default
node dist/graylog-mcp.js add staging --url https://graylog.staging.example.com
node dist/graylog-mcp.js test
```

`add` prompts for the token without showing it, or reads it from standard input. Other commands are `list`, `default <name>` and `remove <name>`. Changes apply to a running server at once.

They are stored in `~/.config/graylog-mcp/config.json`, readable only by you, which you can also edit by hand:

```json
{
  "defaultInstance": "prod",
  "instances": {
    "prod": {
      "url": "https://graylog.example.com",
      "description": "Production, EU",
      "token": "..."
    },
    "staging": {
      "url": "https://graylog.staging.example.com",
      "tokenEnv": "GRAYLOG_STAGING_TOKEN",
      "caFile": "/etc/ssl/company-ca.pem"
    }
  }
}
```

| Key | Meaning |
| --- | --- |
| `url` | Web interface URL, including any path prefix |
| `token` or `tokenEnv` | The API token, or the environment variable that holds it |
| `description` | Shown to the AI to help it choose an instance |
| `caFile` | CA certificate, for a private authority |
| `insecureSkipVerify` | `true` turns off TLS verification; prefer `caFile` |
| `timeoutSeconds` | Request timeout, default 70 |

| Environment variable | Meaning |
| --- | --- |
| `GRAYLOG_MCP_CONFIG` | Use another configuration file |
| `GRAYLOG_URL`, `GRAYLOG_API_TOKEN` | Define one instance, named `main`, without a file. In Claude Code the plugin options set these. |

If there are several instances and no default, the AI must name one on each call.

## Tools

All tools except `list_instances` take an optional `instance`.

| Tool | Purpose |
| --- | --- |
| `list_instances` | Configured instances; can check connection and version |
| `search_messages` | Search messages by query, streams and time range |
| `get_message` | One message in full |
| `aggregate_messages` | Counts, averages, percentiles and more, by field or time bucket |
| `list_streams`, `list_fields` | What can be searched |
| `search_events`, `list_event_definitions` | Alerts, events and the rules behind them |
| `list_inputs`, `list_index_sets` | Ingestion and storage setup |
| `get_system_status` | Version, nodes, indexer health, notifications, indexing failures |

## Security

- Tokens are sent only to the configured host. Redirects are not followed, and tokens never appear in tool output.
- The plugin connects only to the servers you configure. It has no telemetry. See the [privacy policy](PRIVACY.md).
- Log content goes to your AI provider. Limit the token's streams if some logs must not.
- Logs can contain text written by attackers. The server tells the model not to follow instructions in logs, but keep that in mind when the same assistant also has tools that change things.

## Troubleshooting

| Message | What to do |
| --- | --- |
| The API token was rejected (401) | Create a new token; they can expire. Enter the token itself, not a password. |
| Lacks the permission (403) | Share the stream with the token's user. Indexing failures and some notifications need an administrator. |
| TLS certificate not trusted | Use `add` with `--ca-file` and your company's CA certificate. |
| Was redirected | Use the exact URL, with `https://` if the server requires it. |
| No answer within 70s | Use a shorter time range, or raise `timeoutSeconds`. |
| Several instances and none is the default | Run the `default <name>` command, or name the instance in your request. |

For anything else, [open an issue](https://github.com/gmanucci/graylog-mcp/issues). Leave out tokens and private log content.

## Development

```sh
npm install
npm run typecheck
npm test            # against a fake Graylog; needs Node.js 22.18+
npm run test:live   # against the demo, see demo/README.md
```

Commit `dist/` with your changes: the plugin runs it directly. It is an unminified build of `src/`, with dependencies in `dist/vendor/`; CI checks that it matches. For a release, raise the version in both `package.json` and `.claude-plugin/plugin.json`.

## License

[MIT](LICENSE). Bundled dependencies are listed in [dist/THIRD_PARTY_LICENSES.txt](dist/THIRD_PARTY_LICENSES.txt).
