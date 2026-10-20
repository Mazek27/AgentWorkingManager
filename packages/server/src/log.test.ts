import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  configureLogger,
  createLogger,
  type LoggerConfig,
  log,
  logger,
  loggerConfigFromEnv,
  resetLogger,
} from './log.js';

const NOW = new Date('2026-10-20T12:34:56.789Z');

function collect(cfg: Partial<LoggerConfig> = {}) {
  const lines: string[] = [];
  const config: LoggerConfig = {
    level: 'debug',
    format: 'json',
    now: () => NOW,
    stream: { write: (s: string) => lines.push(s) },
    ...cfg,
  };
  const records = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { lines, records, config };
}

afterEach(() => {
  resetLogger();
  vi.restoreAllMocks();
});

describe('loggerConfigFromEnv', () => {
  it('defaults to info, pretty on a TTY and json otherwise', () => {
    expect(loggerConfigFromEnv({}, true)).toMatchObject({ level: 'info', format: 'pretty', colors: true });
    expect(loggerConfigFromEnv({}, false)).toMatchObject({ level: 'info', format: 'json', colors: false });
  });

  it('reads AWM_LOG_LEVEL / AWM_LOG_FORMAT, an unknown level is info', () => {
    expect(loggerConfigFromEnv({ AWM_LOG_LEVEL: 'DEBUG', AWM_LOG_FORMAT: 'json' }, true)).toMatchObject({
      level: 'debug',
      format: 'json',
    });
    expect(loggerConfigFromEnv({ AWM_LOG_LEVEL: 'loud', AWM_LOG_FORMAT: 'xml' }, false)).toMatchObject({
      level: 'info',
      format: 'json',
    });
    expect(loggerConfigFromEnv({ AWM_LOG_LEVEL: 'silent', AWM_LOG_FORMAT: 'pretty' }, false)).toMatchObject({
      level: 'silent',
      format: 'pretty',
      colors: false,
    });
    expect(loggerConfigFromEnv({ NO_COLOR: '1' }, true).colors).toBe(false);
  });
});

describe('json format', () => {
  it('writes one line per record with time, level, subsystem, msg and the fields', () => {
    const { lines, records, config } = collect();
    createLogger({ config, fields: { subsystem: 'http' } }).info('request', { status: 200, path: '/api/x' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      '{"time":"2026-10-20T12:34:56.789Z","level":"info","subsystem":"http","msg":"request","status":200,"path":"/api/x"}\n',
    );
    expect(records()[0]).toEqual({
      time: NOW.toISOString(),
      level: 'info',
      subsystem: 'http',
      msg: 'request',
      status: 200,
      path: '/api/x',
    });
  });

  it('filters by level; silent writes nothing', () => {
    const a = collect({ level: 'warn' });
    const l = createLogger({ config: a.config });
    l.debug('d');
    l.info('i');
    l.warn('w');
    l.error('e');
    expect(a.records().map((r) => r.level)).toEqual(['warn', 'error']);
    expect(l.isLevelEnabled('info')).toBe(false);
    expect(l.isLevelEnabled('error')).toBe(true);

    const b = collect({ level: 'silent' });
    createLogger({ config: b.config }).error('nope');
    expect(b.lines).toEqual([]);
  });

  it('child loggers merge bound fields; record fields win, fixed keys are never overridden', () => {
    const { records, config } = collect();
    const child = createLogger({ config }).child({ subsystem: 'mcp', a: 1 }).child({ b: 2 });
    child.info('hi', { a: 3, msg: 'spoof', level: 'error', time: 'x' });
    expect(records()[0]).toEqual({ time: NOW.toISOString(), level: 'info', subsystem: 'mcp', msg: 'hi', a: 3, b: 2 });
  });

  it('serialises Errors, bigints and cycles without throwing', () => {
    const { records, config } = collect();
    const err = new Error('boom', { cause: new TypeError('inner') });
    const loop: Record<string, unknown> = { name: 'loop' };
    loop.self = loop;
    const selfCause = new Error('again');
    (selfCause as Error & { cause?: unknown }).cause = selfCause;
    const shared = { x: 1 };
    createLogger({ config }).error('failed', { err, n: 10n, loop, selfCause, pair: [shared, shared] });
    const r = records()[0]!;
    expect(r.err).toMatchObject({ name: 'Error', message: 'boom', cause: { name: 'TypeError', message: 'inner' } });
    expect(typeof (r.err as { stack: unknown }).stack).toBe('string');
    expect(r.n).toBe('10');
    expect(r.loop).toEqual({ name: 'loop', self: '[Circular]' });
    expect(r.selfCause).toMatchObject({ message: 'again', cause: '[Circular]' });
    expect(r.pair).toEqual([{ x: 1 }, { x: 1 }]);
  });

  it('falls back to a minimal record when a value cannot be serialised', () => {
    const { records, config } = collect();
    const bad = {
      toJSON() {
        throw new Error('nope');
      },
    };
    expect(() => createLogger({ config, fields: { subsystem: 'x' } }).info('m', { bad })).not.toThrow();
    expect(records()[0]).toEqual({
      time: NOW.toISOString(),
      level: 'info',
      subsystem: 'x',
      msg: 'm',
      logError: 'nope',
    });
  });

  it('never throws when the stream fails', () => {
    const config: LoggerConfig = {
      level: 'debug',
      format: 'json',
      stream: {
        write: () => {
          throw new Error('EPIPE');
        },
      },
    };
    expect(() => createLogger({ config }).error('x')).not.toThrow();
  });
});

describe('pretty format', () => {
  it('writes HH:MM:SS.mmm LEVEL [subsystem] msg key=value', () => {
    const local = new Date(2026, 9, 20, 3, 4, 5, 6);
    const { lines, config } = collect({ format: 'pretty', now: () => local });
    createLogger({ config, fields: { subsystem: 'http' } }).warn('slow request', {
      ms: 12.5,
      path: '/api/x',
      note: 'two words',
      skip: undefined,
    });
    expect(lines[0]).toBe('03:04:05.006 WARN  [http] slow request ms=12.5 path=/api/x note="two words"\n');
  });

  it('prints Error fields by message with the stack below, and colours only when enabled', () => {
    const { lines, config } = collect({ format: 'pretty', colors: true });
    createLogger({ config }).error('failed', { err: new Error('boom') });
    const [first, ...rest] = lines[0]!.split('\n');
    expect(first).toContain('\x1b[31mERROR\x1b[0m failed err="Error: boom"');
    expect(rest[0]).toMatch(/^ {2}Error: boom/);
  });
});

describe('global config', () => {
  it('routes debug/info to stdout and warn/error to stderr by default', () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    configureLogger({ level: 'debug', format: 'json' });
    log.info('to stdout');
    logger('sweeper').error('to stderr');
    expect(out).toHaveBeenCalledTimes(1);
    expect(String(out.mock.calls[0]![0])).toContain('"msg":"to stdout"');
    expect(err).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(err.mock.calls[0]![0]))).toMatchObject({
      level: 'error',
      subsystem: 'sweeper',
      msg: 'to stderr',
    });
  });

  it('configureLogger applies to loggers created before it; logger(name) is cached', () => {
    const lines: string[] = [];
    const http = logger('http');
    expect(logger('http')).toBe(http);
    configureLogger({ level: 'info', format: 'json', stream: { write: (s: string) => lines.push(s) } });
    http.debug('hidden');
    http.info('shown');
    expect(lines.map((l) => JSON.parse(l).msg)).toEqual(['shown']);
  });
});
