/**
 * Tool helpers around dsh's `defineTool` (docs/02 §4: 12 copilot tools, all
 * returning text blocks that the model and the UI can both render).
 */
export { defineTool } from '@deepseek-ai/dsh-tools';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';

export function textBlocks(text: string): ContentBlock[] {
  return [{ type: 'text', text }];
}

/** `output.render` for tools whose value is already prose or Markdown. */
export function renderText(_args: unknown, value: string): ContentBlock[] {
  return textBlocks(value);
}

/** `output.render` for structured values: pretty JSON, which the model reads well. */
export function renderJson(_args: unknown, value: unknown): ContentBlock[] {
  return textBlocks(JSON.stringify(value, null, 2));
}

/** A failure the model should see and act on (as opposed to a crash of the plugin). */
export class ToolFailure extends Error {
  readonly code: string;
  constructor(
    message: string,
    code = 'tool_error',
  ) {
    super(message);
    this.code = code;
    this.name = 'ToolFailure';
  }
}

/** dsh session the tool call belongs to, for per-session pseudonym maps and audit rows. */
export function sessionKeyOf(exec: ToolRunContext): string | undefined {
  const id = (exec.agent as { session?: { id?: unknown } } | undefined)?.session?.id;
  return typeof id === 'string' ? id : undefined;
}

/** `exec.signal`, further limited by a tool timeout. */
export function callSignal(exec: ToolRunContext, timeoutMs: number): AbortSignal {
  return AbortSignal.any([exec.signal, AbortSignal.timeout(timeoutMs)]);
}

/** Standard "vault is locked" failure every vault-backed tool starts with. */
export function requireUnlocked(locked: boolean, what = 'this tool'): void {
  if (locked) throw new ToolFailure(`The LifeMesh vault is locked. Unlock it with your passphrase or recovery phrase before using ${what}.`, 'vault_locked');
}
