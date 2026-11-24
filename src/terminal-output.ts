import { Transform, type TransformCallback } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

const screen = '\x1b[?1049';
// eslint-disable-next-line no-control-regex -- Match actual terminal CSI escapes.
const ansi = /\x1b\[[0-?]*[ -/]*[@-~]/g;

/** Full-screen drawing passes through immediately. Only the native CLI's
 * plain-text exit footer is reduced; errors and unknown output remain visible. */
export class TerminalOutput extends Transform {
  private decoder = new StringDecoder('utf8');
  private carry = '';
  private footer = false;
  private line = '';
  private resumeThread?: string;
  constructor(private endpoint: string) {
    super();
  }

  override _transform(data: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
    this.accept(this.decoder.write(data));
    done();
  }
  private accept(text: string) {
    text = this.carry + text;
    this.carry = '';
    // Keep only a possible split alternate-screen escape, never a frame.
    for (let n = Math.min(screen.length, text.length); n > 0; n--) {
      if (screen.startsWith(text.slice(-n))) {
        this.carry = text.slice(-n);
        text = text.slice(0, -n);
        break;
      }
    }
    // eslint-disable-next-line no-control-regex -- Track alternate-screen state.
    const marker = /\x1b\[\?1049([hl])/g;
    let start = 0;
    for (const match of text.matchAll(marker)) {
      this.output(text.slice(start, match.index));
      this.flushLine();
      this.push(match[0]);
      this.footer = match[1] === 'l';
      start = match.index + match[0].length;
    }
    this.output(text.slice(start));
  }
  private output(text: string) {
    if (!this.footer) {
      this.push(text);
      return;
    }
    for (const part of text.split(/(?<=\n)/)) {
      this.line += part;
      if (this.line.endsWith('\n')) this.flushLine();
      else if (this.line.length > 8192) {
        this.push(this.line);
        this.line = '';
      }
    }
  }
  private flushLine() {
    if (!this.line) return;
    const plain = this.line.replace(ansi, '').trim();
    const command = plain.startsWith('codex ') && plain.includes(this.endpoint);
    const known =
      plain.startsWith('Disconnected from this task.') ||
      plain === 'To reconnect, run:' ||
      plain === 'To continue this session, run:' ||
      /^Token usage(?: so far)?:/.test(plain) ||
      (plain.startsWith('Stop the current turn: run ') && plain.includes(this.endpoint)) ||
      command;
    if (command)
      this.resumeThread = /\bresume ([0-9a-f-]{36})\b/i.exec(plain)?.[1] ?? this.resumeThread;
    // Keep terminal restoration/style escapes even when dropping footer text.
    this.push(known ? (this.line.match(ansi) ?? []).join('') : this.line);
    this.line = '';
  }
  override _flush(done: TransformCallback) {
    this.accept(this.decoder.end());
    this.output(this.carry);
    this.carry = '';
    this.flushLine();
    if (this.resumeThread) this.push(`Resume with: sloppy codex resume ${this.resumeThread}\n`);
    done();
  }
}
