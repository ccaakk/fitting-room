/** 流式视觉模型 JSON 中已经完整到达的部分。 */
export type VisionJsonStreamEvent =
  | { type: 'field'; key: string; value: unknown }
  | { type: 'item'; index: number; value: unknown }
  | { type: 'itemsClosed' }
  | { type: 'rootClosed' }
  | { type: 'error'; message: string };

interface ObjectFrame {
  type: 'object';
  isRoot: boolean;
  state: 'keyOrEnd' | 'colon' | 'value' | 'inValue' | 'commaOrEnd';
  key: string;
  keyStart: number;
  valueStart: number;
}

interface ArrayFrame {
  type: 'array';
  /** 顶层 items 数组：每个元素闭合时单独产出。 */
  isItems: boolean;
  state: 'valueOrEnd' | 'inValue' | 'commaOrEnd';
  index: number;
  valueStart: number;
}

type Frame = ObjectFrame | ArrayFrame;

function isWhitespace(char: string): boolean {
  return char === ' ' || char === '\n' || char === '\r' || char === '\t';
}

/**
 * 逐字符扫描模型输出，找出顶层字段和顶层 items 数组里已经闭合的元素。
 * 只对完整片段做 JSON.parse，不解析半截 JSON；跨分片、字符串里的括号和转义都按结构跳过。
 */
export class VisionJsonStreamParser {
  private text = '';
  private cursor = 0;
  private stack: Frame[] = [];
  private rootStarted = false;
  private rootClosed = false;
  private failed = false;

  private stringMode: 'key' | 'value' | null = null;
  private stringStart = -1;
  private stringEscaped = false;
  private stringParent: Frame | null = null;

  private primitiveStart = -1;
  private primitiveParent: Frame | null = null;

  push(chunk: string): VisionJsonStreamEvent[] {
    const events: VisionJsonStreamEvent[] = [];
    if (!chunk || this.failed) return events;
    this.text += chunk;
    const text = this.text;

    while (this.cursor < text.length && !this.failed) {
      const char = text[this.cursor]!;

      if (this.stringMode) {
        if (this.stringEscaped) {
          this.stringEscaped = false;
        } else if (char === '\\') {
          this.stringEscaped = true;
        } else if (char === '"') {
          const end = this.cursor + 1;
          if (this.stringMode === 'key') {
            const frame = this.stack[this.stack.length - 1];
            if (frame?.type === 'object') {
              const parsed = this.parseSlice(this.stringStart, end, events);
              frame.key = typeof parsed === 'string' ? parsed : '';
              frame.state = 'colon';
            }
          } else if (this.stringParent) {
            const parent = this.stringParent;
            parent.state = 'commaOrEnd';
            this.finishValue(parent, end, events);
          }
          this.stringMode = null;
          this.stringStart = -1;
          this.stringParent = null;
        }
        this.cursor += 1;
        continue;
      }

      if (this.primitiveStart >= 0) {
        if (isWhitespace(char) || char === ',' || char === '}' || char === ']') {
          const raw = text.slice(this.primitiveStart, this.cursor).trimEnd();
          const end = this.primitiveStart + raw.length;
          const parent = this.primitiveParent;
          this.primitiveStart = -1;
          this.primitiveParent = null;
          if (parent) this.finishValue(parent, end, events);
          // 重新处理分隔符本身。
          continue;
        }
        this.cursor += 1;
        continue;
      }

      if (!this.rootStarted) {
        if (char === '{') {
          this.rootStarted = true;
          this.stack.push({
            type: 'object',
            isRoot: true,
            state: 'keyOrEnd',
            key: '',
            keyStart: -1,
            valueStart: -1,
          });
        }
        this.cursor += 1;
        continue;
      }

      if (this.rootClosed) {
        this.cursor += 1;
        continue;
      }

      const frame = this.stack[this.stack.length - 1];
      if (!frame) {
        this.cursor += 1;
        continue;
      }

      if (isWhitespace(char)) {
        this.cursor += 1;
        continue;
      }

      if (frame.type === 'object') {
        if (frame.state === 'keyOrEnd') {
          if (char === '}') {
            this.closeContainer(frame, this.cursor + 1, events);
            this.cursor += 1;
          } else if (char === '"') {
            this.stringMode = 'key';
            this.stringStart = this.cursor;
            this.cursor += 1;
          } else {
            this.fail('视觉模型 JSON 的对象键不合法', events);
          }
          continue;
        }
        if (frame.state === 'colon') {
          if (char === ':') {
            frame.state = 'value';
            this.cursor += 1;
          } else {
            this.fail('视觉模型 JSON 缺少冒号', events);
          }
          continue;
        }
        if (frame.state === 'value') {
          frame.state = 'inValue';
          frame.valueStart = this.cursor;
          this.beginValue(frame, char, events);
          continue;
        }
        if (frame.state === 'commaOrEnd') {
          if (char === ',') {
            frame.state = 'keyOrEnd';
            this.cursor += 1;
          } else if (char === '}') {
            this.closeContainer(frame, this.cursor + 1, events);
            this.cursor += 1;
          } else {
            this.fail('视觉模型 JSON 的字段之间缺少逗号', events);
          }
          continue;
        }
        this.cursor += 1;
        continue;
      }

      if (frame.state === 'valueOrEnd') {
        if (char === ']') {
          this.closeContainer(frame, this.cursor + 1, events);
          this.cursor += 1;
        } else {
          frame.state = 'inValue';
          frame.valueStart = this.cursor;
          this.beginValue(frame, char, events);
        }
        continue;
      }
      if (frame.state === 'commaOrEnd') {
        if (char === ',') {
          frame.state = 'valueOrEnd';
          this.cursor += 1;
        } else if (char === ']') {
          this.closeContainer(frame, this.cursor + 1, events);
          this.cursor += 1;
        } else {
          this.fail('视觉模型 JSON 的数组元素之间缺少逗号', events);
        }
        continue;
      }
      this.cursor += 1;
    }

    return events;
  }

  private beginValue(parent: Frame, char: string, events: VisionJsonStreamEvent[]): void {
    if (char === '{') {
      this.stack.push({
        type: 'object',
        isRoot: false,
        state: 'keyOrEnd',
        key: '',
        keyStart: -1,
        valueStart: -1,
      });
      this.cursor += 1;
      return;
    }
    if (char === '[') {
      this.stack.push({
        type: 'array',
        isItems: parent.type === 'object' && parent.isRoot && parent.key === 'items',
        state: 'valueOrEnd',
        index: 0,
        valueStart: -1,
      });
      this.cursor += 1;
      return;
    }
    if (char === '"') {
      this.stringMode = 'value';
      this.stringStart = this.cursor;
      this.stringEscaped = false;
      this.stringParent = parent;
      this.cursor += 1;
      return;
    }
    this.primitiveStart = this.cursor;
    this.primitiveParent = parent;
    this.cursor += 1;
  }

  private closeContainer(frame: Frame, end: number, events: VisionJsonStreamEvent[]): void {
    const top = this.stack.pop();
    if (top !== frame) {
      this.fail('视觉模型 JSON 的容器嵌套不匹配', events);
      return;
    }
    if (frame.type === 'array' && frame.isItems) events.push({ type: 'itemsClosed' });
    if (frame.type === 'object' && frame.isRoot) {
      this.rootClosed = true;
      events.push({ type: 'rootClosed' });
      return;
    }
    const parent = this.stack[this.stack.length - 1];
    if (parent) this.finishValue(parent, end, events);
  }

  private finishValue(parent: Frame, end: number, events: VisionJsonStreamEvent[]): void {
    if (parent.type === 'array') {
      if (parent.isItems) {
        const parsed = this.parseSlice(parent.valueStart, end, events);
        if (parsed !== undefined) events.push({ type: 'item', index: parent.index, value: parsed });
        parent.index += 1;
      }
      parent.state = 'commaOrEnd';
      return;
    }
    if (parent.isRoot && parent.key !== 'items') {
      const parsed = this.parseSlice(parent.valueStart, end, events);
      if (parsed !== undefined) events.push({ type: 'field', key: parent.key, value: parsed });
    }
    parent.state = 'commaOrEnd';
  }

  private parseSlice(start: number, end: number, events: VisionJsonStreamEvent[]): unknown {
    try {
      return JSON.parse(this.text.slice(start, end));
    } catch {
      events.push({ type: 'error', message: '视觉模型 JSON 的完整片段无法解析' });
      return undefined;
    }
  }

  private fail(message: string, events: VisionJsonStreamEvent[]): void {
    this.failed = true;
    events.push({ type: 'error', message });
  }
}