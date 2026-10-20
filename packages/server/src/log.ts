// Structured logging for the server: one record per line, JSON (`AWM_LOG_FORMAT=json`, the default without a TTY)
// or a short human form (`pretty`, the default on a TTY), filtered by `AWM_LOG_LEVEL` (debug | info | warn | error |
// silent, default info).
//
// Built-in on purpose, no pino: the server logs a few records per request at most, a synchronous JSON writer is
// enough, and it keeps the image and the dependency tree small. A record is
// `{"time":ISO,"level":"info","subsystem":"http","msg":"...", ...fields}`; Error values become `{name, message, stack}`,
// bigints strings, cycles "[Circular]", and a record that still cannot be serialised falls back to a minimal one:
// logging never throws.
//
// debug / info go to stdout, warn / error to stderr (or everything to one injected stream, for tests). The config is
// read from the environment lazily on the first record; `configureLogger` replaces it (also for loggers created
// before, since every logger reads the current config per record).

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
/** A level a record can have (`silent` only turns logging off). */
export type RecordLevel = Exclude<LogLevel, 'silent'>;
export type LogFormat = 'json' | 'pretty';
export type LogFields = Record<string, unknown>;

/** Where lines go: anything with a `write(string)` (process.stdout, a test collector). */
export interface LogStream {
  write(chunk: string): unknown;
}

export interface LoggerConfig {
  level: LogLevel;
  format: LogFormat;
  /** One stream for every level (default: stdout for debug / info, stderr for warn / error). */
  stream?: LogStream;
  /** Clock (default `new Date()`). */
  now?: () => Date;
  /** ANSI colours in the pretty format (default false; `loggerConfigFromEnv` turns them on for a TTY). */
  colors?: boolean;
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger whose records carry `fields` too (the record's own fields win on a clash). */
  child(fields: LogFields): Logger;
  /** Whether a record of `level` would be written now (skip building expensive fields otherwise). */
  isLevelEnabled(level: RecordLevel): boolean;
}

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const isLogLevel = (v: string): v is LogLevel => (LOG_LEVELS as readonly string[]).includes(v);

/**
 * Logger config from the environment: `AWM_LOG_LEVEL` (default `info`; an unknown value is `info`) and
 * `AWM_LOG_FORMAT` `json` | `pretty` (default `pretty` when stderr is a TTY, else `json`). Colours only on a TTY
 * and without `NO_COLOR`.
 */
export function loggerConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = Boolean(process.stderr.isTTY),
): LoggerConfig {
  const rawLevel = env.AWM_LOG_LEVEL?.trim().toLowerCase() ?? '';
  const rawFormat = env.AWM_LOG_FORMAT?.trim().toLowerCase() ?? '';
  const format: LogFormat = rawFormat === 'json' || rawFormat === 'pretty' ? rawFormat : isTTY ? 'pretty' : 'json';
  return {
    level: isLogLevel(rawLevel) ? rawLevel : 'info',
    format,
    colors: format === 'pretty' && isTTY && env.NO_COLOR === undefined,
  };
}

let current: LoggerConfig | undefined;

/** Replaces the global logger config (fields left out take the env defaults). */
export function configureLogger(cfg: Partial<LoggerConfig>): void {
  current = { ...loggerConfigFromEnv(), ...cfg };
}

/** Drops the global config; the next record reads the environment again (tests). */
export function resetLogger(): void {
  current = undefined;
}

function globalConfig(): LoggerConfig {
  current ??= loggerConfigFromEnv();
  return current;
}

/** `{name, message, stack}` (+ `code` / `cause` when set) of an Error. */
function serializeError(err: Error): LogFields {
  const out: LogFields = { name: err.name, message: err.message, stack: err.stack };
  const { code, cause } = err as Error & { code?: unknown; cause?: unknown };
  if (code !== undefined) out.code = code;
  if (cause !== undefined) out.cause = cause;
  return out;
}

/** JSON.stringify that never throws: Errors, bigints and cycles handled, anything else falls back to a minimal record. */
function safeStringify(record: LogFields): string {
  const ancestors: object[] = [];
  // Serialised Error -> the Error itself, so an error whose `cause` chain loops back is a cycle too.
  const errorOf = new WeakMap<object, Error>();
  function replacer(this: unknown, _key: string, value: unknown): unknown {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value !== 'object' || value === null) return value;
    // `this` is the object holding `value`: drop the ancestors that are not on the current path.
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
    if (ancestors.some((a) => a === value || errorOf.get(a) === value)) return '[Circular]';
    let out: object = value;
    if (value instanceof Error) {
      out = serializeError(value);
      errorOf.set(out, value);
    }
    ancestors.push(out);
    return out;
  }
  try {
    return JSON.stringify(record, replacer);
  } catch (err) {
    return JSON.stringify({
      time: record.time,
      level: record.level,
      ...(typeof record.subsystem === 'string' ? { subsystem: record.subsystem } : {}),
      msg: String(record.msg),
      logError: err instanceof Error ? err.message : String(err),
    });
  }
}

const COLORS: Record<RecordLevel, string> = {
  debug: '\x1b[90m',
  info: '\x1b[36m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
};
const RESET = '\x1b[0m';
const pad = (n: number, w = 2) => String(n).padStart(w, '0');

function prettyValue(value: unknown): string {
  if (typeof value === 'string') return /^[^\s"=]+$/.test(value) ? value : JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined)
    return String(value);
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Error) return JSON.stringify(`${value.name}: ${value.message}`);
  const json = safeStringify({ v: value });
  return json.slice(5, -1); // strip `{"v":` and `}`
}

/** `HH:MM:SS.mmm LEVEL [subsystem] msg key=value ...` (local time), stacks of Error fields on the following lines. */
function formatPretty(level: RecordLevel, time: Date, msg: string, fields: LogFields, colors: boolean): string {
  const clock = `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}.${pad(time.getMilliseconds(), 3)}`;
  const name = level.toUpperCase().padEnd(5);
  const { subsystem, ...rest } = fields;
  let line = `${clock} ${colors ? `${COLORS[level]}${name}${RESET}` : name}`;
  if (subsystem !== undefined) line += ` [${String(subsystem)}]`;
  line += ` ${msg}`;
  const stacks: string[] = [];
  for (const [key, value] of Object.entries(rest)) {
    if (value === undefined) continue;
    line += ` ${key}=${prettyValue(value)}`;
    if (value instanceof Error && value.stack) stacks.push(value.stack);
  }
  for (const stack of stacks) line += `\n  ${stack.split('\n').join('\n  ')}`;
  return line;
}

export interface CreateLoggerOptions {
  /** Fields bound to every record (e.g. `{ subsystem: 'http' }`). */
  fields?: LogFields;
  /** A config of its own (tests); default the global one (`configureLogger` / env). */
  config?: LoggerConfig;
}

export function createLogger(opts: CreateLoggerOptions = {}): Logger {
  const bound = opts.fields ?? {};
  const cfg = () => opts.config ?? globalConfig();
  const enabled = (level: RecordLevel) => RANK[level] >= RANK[cfg().level];

  const write = (level: RecordLevel, msg: string, fields?: LogFields) => {
    const c = cfg();
    if (RANK[level] < RANK[c.level]) return;
    try {
      const time = c.now ? c.now() : new Date();
      const merged: LogFields = { ...bound, ...fields };
      let line: string;
      if (c.format === 'pretty') {
        line = formatPretty(level, time, msg, merged, c.colors ?? false);
      } else {
        const { subsystem, ...rest } = merged;
        // Fixed keys first and never overridden by a field of the same name.
        const record: LogFields = {
          time: time.toISOString(),
          level,
          ...(subsystem !== undefined ? { subsystem } : {}),
          msg,
        };
        for (const [k, v] of Object.entries(rest)) if (!(k in record)) record[k] = v;
        line = safeStringify(record);
      }
      const stream = c.stream ?? (RANK[level] >= RANK.warn ? process.stderr : process.stdout);
      stream.write(`${line}\n`);
    } catch {
      // Logging never breaks the caller (closed stream, broken clock, ...).
    }
  };

  return {
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
    child: (fields) => createLogger({ ...opts, fields: { ...bound, ...fields } }),
    isLevelEnabled: enabled,
  };
}

/** Root logger (no subsystem). */
export const log: Logger = createLogger();

/** The server's subsystems; any other name works too. */
export type Subsystem =
  | 'server'
  | 'http'
  | 'mcp'
  | 'ws'
  | 'sweeper'
  | 'outbox'
  | 'embeddings'
  | 'scheduler'
  | 'webhooks'
  | 'mail'
  | 'push'
  | 'github'
  | 'agent-auth';

const subsystemLoggers = new Map<string, Logger>();

/** The child logger of a subsystem (`{ subsystem }` bound), cached per name. */
export function logger(subsystem: Subsystem | (string & {})): Logger {
  let l = subsystemLoggers.get(subsystem);
  if (!l) {
    l = log.child({ subsystem });
    subsystemLoggers.set(subsystem, l);
  }
  return l;
}
