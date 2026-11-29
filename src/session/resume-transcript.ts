import type { Dialogue } from '../agent/types.js';

export interface ResumeTranscriptEntry {
  role: 'user' | 'assistant';
  text: string;
}

/** Preserve visible conversation content for the `--continue` UI transcript. */
export function buildResumeTranscript(history: Dialogue[]): ResumeTranscriptEntry[] {
  return history.flatMap((message) => {
    const text = extractVisibleText(message).trim();
    return text ? [{ role: message.role, text }] : [];
  });
}

function extractVisibleText(message: Dialogue): string {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';

  return message.content
    .map((part) => 'type' in part && part.type === 'text' ? part.text : '')
    .filter(Boolean)
    .join('\n');
}
