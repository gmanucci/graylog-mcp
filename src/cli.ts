import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { GraylogClient } from "./client.ts";
import {
  configPath, defaultName, ENV_INSTANCE, type InstanceConfig, loadConfig, NAME_PATTERN, normalizeUrl,
  readConfigFile, resolveInstance, UserError, writeConfigFile,
} from "./config.ts";
import { checkInstance } from "./tools.ts";

export const USAGE = `Usage:
  graylog-mcp                      Run the MCP server on stdio
  graylog-mcp add <name> --url <url> [options]
                                   Add or replace an instance; asks for the API token
      --description <text>         Tells the AI what this instance holds
      --token-env <VAR>            Read the token from this variable instead of storing it
      --ca-file <path>             CA certificate for a private TLS authority
      --insecure                   Do not verify the TLS certificate
      --default                    Make this the default instance
  graylog-mcp list                 List instances
  graylog-mcp test [name]          Check the connection and token
  graylog-mcp default <name>       Set the default instance
  graylog-mcp remove <name>        Remove an instance

Configuration file: ${configPath()}`;

export async function runCli(argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv);
  const [command, name, ...extra] = positionals;
  if (values.help || command === "help") {
    console.log(USAGE);
    return 0;
  }
  if (extra.length > 0) throw new UserError(`Unexpected argument: ${extra[0]}`);

  switch (command) {
    case "add": {
      if (!name || !values.url) throw new UserError("Usage: graylog-mcp add <name> --url <url>");
      if (!NAME_PATTERN.test(name) || name === ENV_INSTANCE) throw new UserError(`"${name}" cannot be used as an instance name`);
      const config = readConfigFile();
      const instance: InstanceConfig = { url: normalizeUrl(values.url) };
      if (values.description) instance.description = values.description;
      if (values["ca-file"]) instance.caFile = resolve(values["ca-file"]);
      if (values.insecure) instance.insecureSkipVerify = true;
      if (values["token-env"]) instance.tokenEnv = values["token-env"];
      else instance.token = await readToken();
      if (instance.url.startsWith("http:")) console.error("Warning: with http:// the API token is sent unencrypted.");
      config.instances[name] = instance;
      if (values.default) config.defaultInstance = name;
      writeConfigFile(config);
      console.log(`Saved "${name}" to ${configPath()}`);
      return test([name]);
    }
    case "remove": {
      const config = readConfigFile();
      requireInFile(config.instances, name);
      delete config.instances[name!];
      if (config.defaultInstance === name) delete config.defaultInstance;
      writeConfigFile(config);
      console.log(`Removed "${name}". Its token is still valid; delete it in Graylog if it is no longer needed.`);
      return 0;
    }
    case "default": {
      const config = readConfigFile();
      requireInFile(config.instances, name);
      config.defaultInstance = name!;
      writeConfigFile(config);
      console.log(`"${name}" is now the default instance`);
      return 0;
    }
    case "list": {
      const config = loadConfig();
      const fallback = defaultName(config);
      const entries = Object.entries(config.instances);
      if (entries.length === 0) console.log("No instances configured.");
      for (const [n, i] of entries) {
        console.log(`${n}${n === fallback ? " (default)" : ""}  ${i.url}${i.description ? `  ${i.description}` : ""}`);
      }
      return 0;
    }
    case "test":
      return test(name ? [name] : Object.keys(loadConfig().instances));
    default:
      throw new UserError(`Unknown command "${command}"\n\n${USAGE}`);
  }
}

function parse(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        url: { type: "string" },
        description: { type: "string" },
        "token-env": { type: "string" },
        "ca-file": { type: "string" },
        insecure: { type: "boolean" },
        default: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    throw new UserError((e as Error).message);
  }
}

function requireInFile(instances: Record<string, unknown>, name?: string): void {
  if (!name || !Object.hasOwn(instances, name)) {
    throw new UserError(`No instance "${name ?? ""}" in ${configPath()}`);
  }
}

async function test(names: string[]): Promise<number> {
  const config = loadConfig();
  if (names.length === 0) resolveInstance(config); // throws the setup instructions
  let failures = 0;
  for (const name of names) {
    try {
      const { version } = await checkInstance(new GraylogClient(resolveInstance(config, name)));
      console.log(`${name}: OK, Graylog ${version}`);
    } catch (e) {
      failures++;
      console.error(`${name}: FAILED: ${(e as Error).message}`);
    }
  }
  return failures > 0 ? 1 : 0;
}

/** Tokens are never accepted as an argument, which would leave them in the shell history. */
async function readToken(): Promise<string> {
  const token = (process.stdin.isTTY ? await promptHidden("Graylog API token: ") : await readAll()).trim();
  if (!token) throw new UserError("No API token given");
  return token;
}

async function readAll(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

function promptHidden(question: string): Promise<string> {
  const { stdin, stderr } = process;
  stderr.write(question);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return new Promise((done, fail) => {
    let value = "";
    const finish = (settle: () => void) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stderr.write("\n");
      settle();
    };
    const onData = (chunk: string | Buffer) => {
      for (const ch of chunk.toString()) {
        if (ch === "\r" || ch === "\n") return finish(() => done(value));
        if (ch === "\u0003" || ch === "\u0004") return finish(() => fail(new UserError("Cancelled")));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}
