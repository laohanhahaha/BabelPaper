/**
 * Incremental decoder for the line-delimited JSON segment protocol:
 *
 *   {"kind":"segment","sentenceId":"s17","target":"…"}
 *
 * Only complete lines are parsed; partial text never becomes a segment.
 * Each push scans only the newly arrived text, so decoding cost stays
 * linear in the output length.
 */

export interface DecodedRecord {
  sentenceId: string;
  target: string;
}

export interface DecodeResult {
  records: DecodedRecord[];
  errors: string[];
}

export class SegmentStreamDecoder {
  private buffer = '';
  /** Dropping an over-long line until its end. */
  private skipping = false;

  constructor(private readonly maxLineLength = 32_000) {}

  push(delta: string): DecodeResult {
    const out: DecodeResult = { records: [], errors: [] };
    let start = 0;
    let newline = delta.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer + delta.slice(start, newline);
      this.buffer = '';
      if (this.skipping) this.skipping = false;
      else this.parseLine(line, out);
      start = newline + 1;
      newline = delta.indexOf('\n', start);
    }
    if (!this.skipping) {
      this.buffer += delta.slice(start);
      if (this.buffer.length > this.maxLineLength) {
        out.errors.push(`output line longer than ${this.maxLineLength} characters`);
        this.buffer = '';
        this.skipping = true;
      }
    }
    return out;
  }

  /** Flushes a final line that has no trailing newline. */
  end(): DecodeResult {
    const out: DecodeResult = { records: [], errors: [] };
    if (!this.skipping && this.buffer) this.parseLine(this.buffer, out);
    this.buffer = '';
    this.skipping = false;
    return out;
  }

  private parseLine(raw: string, out: DecodeResult): void {
    const line = raw.trim();
    if (!line || line.startsWith('```')) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      out.errors.push(`not JSON: ${line.slice(0, 80)}`);
      return;
    }
    const record = value as { kind?: unknown; sentenceId?: unknown; target?: unknown };
    if (
      typeof value === 'object' &&
      value !== null &&
      (record.kind === undefined || record.kind === 'segment') &&
      typeof record.sentenceId === 'string' &&
      typeof record.target === 'string'
    ) {
      out.records.push({ sentenceId: record.sentenceId, target: record.target });
    } else {
      out.errors.push(`unexpected record: ${line.slice(0, 80)}`);
    }
  }
}
