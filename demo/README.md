# Demo and test environment

Starts a local Graylog with sample data, so that the plugin can be tried or reviewed without access to a real server. Needs Docker with about 4 GB of memory, and Node.js 20 or newer.

```sh
cd demo
docker compose up -d
node seed.mjs        # waits for Graylog, then prints a URL and a read-only API token
```

Enter the printed URL and token as the plugin's options, or use them with the `add` command. The data holds 600 requests from the last 50 minutes to three services. The `checkout` service fails from 20 to 10 minutes ago because its payment provider times out, which also triggers an alert.

Things to ask:

1. "What went wrong in the checkout service in the last hour?"
2. "Chart errors per 5 minutes by service for the last hour."
3. "Which alerts fired today, and what rule triggered them?"

Expect 40 errors, all with status 504.

To run the automated tests against it: `GRAYLOG_LIVE_TOKEN=<token> npm run test:live` in the repository root. Set `GRAYLOG_VERSION`, for example to `5.2` or `7.0`, to test another version. Remove everything with `docker compose down -v`.
