import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

/** An error whose message is meant to be shown to the user or the model as is. */
export class UserError extends Error {}

export const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Name of the instance defined through GRAYLOG_URL / GRAYLOG_API_TOKEN, which the plugin options set. */
export const ENV_INSTANCE = "main";

export function normalizeUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new UserError("Not a valid URL. Expected something like https://graylog.example.com");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new UserError("The Graylog URL must start with https:// or http://");
  }
  if (url.username || url.password) {
    throw new UserError("Do not put credentials in the Graylog URL; use an API token");
  }
  // Accept both the web interface URL and the API URL.
  const path = url.pathname.replace(/\/+$/, "").replace(/\/api$/, "");
  return url.origin + path;
}

const instanceSchema = z
  .strictObject({
    url: z.string(),
    description: z.string().optional(),
    token: z.string().min(1).optional(),
    tokenEnv: z.string().min(1).optional(),
    caFile: z.string().min(1).optional(),
    insecureSkipVerify: z.boolean().optional(),
    timeoutSeconds: z.number().positive().max(600).optional(),
  })
  .refine((i) => (i.token === undefined) !== (i.tokenEnv === undefined), {
    message: "set exactly one of token or tokenEnv",
  });

const configSchema = z.strictObject({
  defaultInstance: z.string().optional(),
  instances: z.record(
    z.string().regex(NAME_PATTERN, "instance names may contain letters, digits, '.', '_' and '-'"),
    instanceSchema,
  ),
});

export type InstanceConfig = z.infer<typeof instanceSchema>;
export type Config = z.infer<typeof configSchema>;
export type Instance = InstanceConfig & { name: string };

export function configPath(): string {
  const explicit = process.env.GRAYLOG_MCP_CONFIG;
  if (explicit) return explicit;
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "graylog-mcp", "config.json");
}

/** Reads only the file, ignoring environment-defined instances. */
export function readConfigFile(): Config {
  const path = configPath();
  if (!existsSync(path)) return { instances: {} };
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    // JSON.parse messages can quote file content, which may include a token.
    const why = e instanceof SyntaxError ? "it is not valid JSON" : (e as Error).message;
    throw new UserError(`Cannot read ${path}: ${why}`);
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new UserError(`Invalid configuration in ${path}:\n${issues.join("\n")}`);
  }
  return parsed.data;
}

export function writeConfigFile(config: Config): void {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** File configuration merged with the optional environment-defined instance. */
export function loadConfig(): Config {
  const config = readConfigFile();
  const url = process.env.GRAYLOG_URL;
  if (url) {
    if (Object.hasOwn(config.instances, ENV_INSTANCE)) {
      throw new UserError(
        `The plugin options or GRAYLOG_URL define an instance named "${ENV_INSTANCE}", but ${configPath()} also defines one. Rename one of them.`,
      );
    }
    config.instances[ENV_INSTANCE] = { url, tokenEnv: "GRAYLOG_API_TOKEN" };
  }
  if (config.defaultInstance && !Object.hasOwn(config.instances, config.defaultInstance)) {
    throw new UserError(`defaultInstance "${config.defaultInstance}" is not a configured instance`);
  }
  return config;
}

export function defaultName(config: Config): string | undefined {
  const names = Object.keys(config.instances);
  return config.defaultInstance ?? (names.length === 1 ? names[0] : undefined);
}

export function resolveInstance(config: Config, requested?: string): Instance {
  const names = Object.keys(config.instances);
  if (names.length === 0) {
    throw new UserError(
      `No Graylog instance is configured. The user must set the plugin options, run "graylog-mcp add <name> --url <url>" in a terminal, or create ${configPath()}.`,
    );
  }
  const name = requested ?? defaultName(config);
  if (name === undefined) {
    throw new UserError(`Several instances are configured and none is the default. Pass "instance": one of ${names.join(", ")}`);
  }
  if (!Object.hasOwn(config.instances, name)) {
    throw new UserError(`Unknown instance "${name}". Configured instances: ${names.join(", ")}`);
  }
  return { name, ...config.instances[name]! };
}

export function resolveToken(instance: Instance): string {
  const token = instance.tokenEnv ? process.env[instance.tokenEnv] : instance.token;
  if (!token) {
    if (instance.name === ENV_INSTANCE) {
      throw new UserError(`Instance "${ENV_INSTANCE}" has a URL but no API token. Set it in the plugin options or in GRAYLOG_API_TOKEN.`);
    }
    throw new UserError(`Instance "${instance.name}": environment variable ${instance.tokenEnv} is not set`);
  }
  return token.trim();
}
