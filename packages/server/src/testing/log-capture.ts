import { configureLogger, type LogFields } from '../log.js';

/** Routes the logger into an array of parsed JSON records (level debug). Pair with `resetLogger()` in `afterEach`. */
export function captureLogs(): { records: LogFields[]; msgs(): string[] } {
  const records: LogFields[] = [];
  configureLogger({
    level: 'debug',
    format: 'json',
    stream: {
      write(chunk: string) {
        for (const line of chunk.split('\n')) if (line) records.push(JSON.parse(line) as LogFields);
      },
    },
  });
  return { records, msgs: () => records.map((r) => String(r.msg)) };
}
