/**
 * Console plumbing for the `dsh health` command line: output, and secrets that never echo.
 * The memory implementation is what the tests drive; `processIo()` wraps the real streams.
 */
import { createInterface } from 'node:readline';

export interface Io {
  /** A line of normal output. */
  out(text: string): void;
  /** A line of diagnostic output (never the command's result). */
  err(text: string): void;
  /** True when a person can be asked a question. */
  readonly interactive: boolean;
  /** Read one secret without echoing it; `undefined` when there is no input to read. */
  secret(prompt: string): Promise<string | undefined>;
  /** Read one line of piped input; `undefined` at EOF. */
  line(): Promise<string | undefined>;
  /** Ask a yes/no question; `undefined` when nobody can answer. */
  confirm(question: string): Promise<boolean | undefined>;
}

export class CliError extends Error {
  readonly exitCode: number;
  constructor(
    message: string,
    exitCode = 1,
  ) {
    super(message);
    this.exitCode = exitCode;
    this.name = 'CliError';
  }
}

/** Usage problems exit with 2 so scripts can tell them apart from failures. */
export class UsageError extends CliError {
  constructor(message: string) {
    super(message, 2);
  }
}

/** Everything the process writes, for tests to assert on. */
export function memoryIo(input: { secrets?: string[]; lines?: string[]; answers?: boolean[]; interactive?: boolean } = {}): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const secrets = [...(input.secrets ?? [])];
  const lines = [...(input.lines ?? [])];
  const answers = [...(input.answers ?? [])];
  return {
    stdout,
    stderr,
    interactive: input.interactive ?? false,
    out: (text) => void stdout.push(text),
    err: (text) => void stderr.push(text),
    secret: async () => secrets.shift(),
    line: async () => lines.shift(),
    confirm: async () => answers.shift(),
  };
}

class ProcessIo implements Io {
  private reader: ReturnType<typeof createInterface> | undefined;

  get interactive(): boolean {
    return Boolean(process.stdin.isTTY);
  }

  out(text: string): void {
    process.stdout.write(`${text}\n`);
  }

  err(text: string): void {
    process.stderr.write(`${text}\n`);
  }

  private lines(): ReturnType<typeof createInterface> {
    this.reader ??= createInterface({ input: process.stdin, terminal: false });
    return this.reader;
  }

  async line(): Promise<string | undefined> {
    const iterator = this.lines()[Symbol.asyncIterator]();
    const { value, done } = await iterator.next();
    if (done) {
      this.reader?.close();
      return undefined;
    }
    return value;
  }

  async secret(prompt: string): Promise<string | undefined> {
    if (!process.stdin.isTTY) return this.line();
    process.stderr.write(prompt);
    process.stderr.write('\x1b[?25l');
    return new Promise((resolve) => {
      let value = '';
      const stdin = process.stdin;
      const finish = () => {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.off('data', onData);
        process.stderr.write('\x1b[?25h\n');
        resolve(value);
      };
      const onData = (chunk: Buffer) => {
        for (const byte of chunk.toString('utf8')) {
          if (byte === '\r' || byte === '\n') return finish();
          if (byte === '\u0003') {
            value = '';
            return finish();
          }
          if (byte === '\u007f' || byte === '\b') value = value.slice(0, -1);
          else value += byte;
        }
      };
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on('data', onData);
    });
  }

  async confirm(question: string): Promise<boolean | undefined> {
    if (!process.stdin.isTTY) return undefined;
    process.stderr.write(`${question} [y/N] `);
    const answer = await new Promise<string>((resolve) => {
      const stdin = process.stdin;
      const onData = (chunk: Buffer) => {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.off('data', onData);
        resolve(chunk.toString('utf8'));
      };
      stdin.setRawMode(true);
      stdin.resume();
      stdin.once('data', onData);
    });
    process.stderr.write('\n');
    return /^y(es)?$/i.test(answer.trim());
  }
}

export function processIo(): Io {
  return new ProcessIo();
}
