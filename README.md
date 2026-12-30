# graylog-mcp

An MCP server and Claude Code plugin that lets AI assistants search and analyse logs in **one or many Graylog instances**, using Graylog API tokens. It is read-only: no tool changes anything in Graylog.

Written against the REST API of Graylog 5.0 to 7.x. It needs Node.js 20 or newer.

> Graylog 7 includes its own MCP endpoint. This project is for older versions, and for working with several instances through one server.

## Install

### Claude Code

```
/plugin marketplace add gmanucci/graylog-mcp
/plugin install graylog@graylog-mcp
```

Then ask Claude to "set up a Graylog instance", or run the commands below.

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
| `GRAYLOG_URL`, `GRAYLOG_API_TOKEN` | Define one extra instance, named `env`, without a file |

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
- Log content goes to your AI provider. Limit the token's streams if some logs must not.
- Logs can contain text written by attackers. The server tells the model not to follow instructions in logs, but keep that in mind when the same assistant also has tools that change things.

## Development

```sh
npm install
npm run typecheck
npm test        # builds, then runs against a fake Graylog; needs Node.js 22.18+
```

Commit `dist/` with your changes: the plugin runs it directly.
