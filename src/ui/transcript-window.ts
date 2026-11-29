export interface TranscriptMessage {
  key: string;
  text: string;
  tokens?: { input: number; output: number; calls: number };
  cost?: number;
  model?: string;
  tier?: string;
}

export interface TranscriptRow {
  key: string;
  role: 'user' | 'assistant' | 'meta';
  text: string;
  code?: boolean;
  raw?: boolean;
}

const SGR_MOUSE_EVENT = /(?:\x1b)?\[<(\d+);\d+;\d+[Mm]/g;

export function isSgrMouseInput(input: string): boolean {
  return /^(?:(?:\x1b)?\[<\d+;\d+;\d+[Mm])+$/u.test(input);
}

export function getTranscriptWheelDelta(input: string): number | null {
  SGR_MOUSE_EVENT.lastIndex = 0;
  let remainder = '';
  let match: RegExpExecArray | null;
  let delta = 0;
  let count = 0;
  let cursor = 0;

  while ((match = SGR_MOUSE_EVENT.exec(input)) !== null) {
    remainder += input.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    count++;
    const button = Number(match[1]);
    if ((button & 0x40) !== 0) delta += (button & 0x03) === 0 ? 1 : -1;
  }
  remainder += input.slice(cursor);
  SGR_MOUSE_EVENT.lastIndex = 0;
  if (remainder.length > 0 || count === 0) return null;
  return delta * 3;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function wrapLine(line: string, width: number): string[] {
  const out: string[] = [];
  let rest = line;
  if (!rest) return [''];
  while (rest.length > width) {
    let cut = rest.lastIndexOf(' ', width);
    if (cut < Math.floor(width * 0.4)) cut = width;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  out.push(rest);
  return out;
}

/** Convert conversation entries into terminal-width rows for the fixed chat viewport. */
export function buildTranscriptRows(messages: TranscriptMessage[], terminalWidth: number): TranscriptRow[] {
  const width = Math.max(20, terminalWidth - 4);
  const rows: TranscriptRow[] = [];

  for (const message of messages) {
    const role = message.key.startsWith('user-') ? 'user' : 'assistant';
    const plain = stripAnsi(message.text);
    // Resumed transcripts already store the user prompt marker; normalize it
    // before adding the single marker used by the viewport.
    const content = role === 'user' ? plain.replace(/^(?:\s*❯\s*)+/, '') : plain;
    const paragraphs = content.split('\n');
    let first = true;
    let inCodeBlock = false;
    for (const paragraph of paragraphs) {
      const prefix = first && role === 'user' ? '❯ ' : role === 'user' ? '  ' : '';
      const wrapped = wrapLine(`${prefix}${paragraph}`, width);
      const opensCodeBlock = role === 'assistant' && paragraph.startsWith('```') && !inCodeBlock;
      const closesCodeBlock = role === 'assistant' && paragraph.startsWith('```') && inCodeBlock;
      const isCode = role === 'assistant' && inCodeBlock && !closesCodeBlock;
      if (opensCodeBlock || closesCodeBlock) inCodeBlock = !inCodeBlock;
      wrapped.forEach((text, index) => rows.push({
        key: `${message.key}:text:${rows.length}:${index}`,
        role,
        text,
        code: isCode,
      }));
      first = false;
    }

    if (message.tokens && (message.tokens.input > 0 || message.tokens.output > 0)) {
      const model = message.model?.split('/').pop();
      const usage = message.tokens.calls > 0 && message.tokens.input === 0
        ? `${message.tokens.calls} calls`
        : `${message.tokens.input.toLocaleString()} in / ${message.tokens.output.toLocaleString()} out`;
      rows.push({
        key: `${message.key}:meta`,
        role: 'meta',
        text: `  ${message.tier ? `[${message.tier}] ` : model ? '[direct] ' : ''}${model ?? ''}${model ? ' · ' : ''}${usage}${message.cost && message.cost > 0 ? ` · $${message.cost.toFixed(4)}` : ''}`,
      });
    }
  }

  return rows;
}

/** Window rows from the bottom; positive scrollFromBottom reveals older chat. */
export function sliceTranscriptWindow(
  rows: TranscriptRow[],
  height: number,
  scrollFromBottom: number,
): { rows: TranscriptRow[]; start: number; end: number } {
  const size = Math.max(1, Math.floor(height));
  const end = Math.max(0, rows.length - Math.max(0, Math.floor(scrollFromBottom)));
  const start = Math.max(0, end - size);
  return { rows: rows.slice(start, end), start, end };
}
