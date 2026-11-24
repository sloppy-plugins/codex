import type { JsonObject } from '@sloppy-plugins/sdk';

export type RequestId = string | number;
export interface Message extends JsonObject {
  id?: RequestId;
  method?: string;
  params?: JsonObject;
}
export interface NativeRequest extends Message {
  id: RequestId;
  method: string;
  params: JsonObject;
}
export function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}
export function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}
export function requestKey(id: RequestId): string {
  // JSON-RPC distinguishes the number 1 from the string "1".
  return JSON.stringify(id);
}
export function message(value: unknown): Message {
  const item = object(value);
  if (
    !item ||
    (item.id !== undefined &&
      typeof item.id !== 'string' &&
      !(typeof item.id === 'number' && Number.isSafeInteger(item.id)))
  )
    throw new Error('Invalid Codex JSON-RPC message');
  if (item.method !== undefined && typeof item.method !== 'string')
    throw new Error('Invalid Codex method');
  if (item.params !== undefined && item.params !== null && !object(item.params))
    throw new Error('Invalid Codex parameters');
  return item as Message;
}

// Native Codex catalog replies can exceed 24 MiB. This transport budget is
// independent of Sloppy's much smaller notification/content limits.
export const MAX_MESSAGE_BYTES = 128 * 1024 * 1024;

/** Bounded JSONL framing; split UTF-8 sequences are decoded by the stream. */
export function jsonLines(
  receive: (value: Message, raw: string) => void,
  maximumBytes = MAX_MESSAGE_BYTES,
) {
  let fragments: string[] = [];
  let bytes = 0;
  return (chunk: string) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf('\n', start);
      const part = end === -1 ? chunk.slice(start) : chunk.slice(start, end);
      bytes += Buffer.byteLength(part);
      if (bytes > maximumBytes)
        throw new Error(`Codex message exceeds the ${maximumBytes}-byte native transport limit`);
      fragments.push(part);
      if (end === -1) return;
      // Count each fragment once and join once per message. Repeatedly scanning
      // and concatenating a growing catalog made startup quadratic in its size.
      const line = fragments.join('');
      fragments = [];
      bytes = 0;
      if (line.trim()) receive(message(JSON.parse(line)), line);
      start = end + 1;
    }
  };
}
