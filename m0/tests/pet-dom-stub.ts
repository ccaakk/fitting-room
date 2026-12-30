/* 测试共用的最小 DOM 桩：经典脚本弹窗模块在 vm 沙箱里跑 open/close/点击/键盘流程用。 */

export class FakeNode {
  tagName: string;
  className = '';
  private textValue = '';
  children: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  attrs = new Map<string, string>();
  listeners: Record<string, Array<(event: any) => void>> = {};
  disabled = false;
  hidden = false;
  src = '';
  alt = '';
  type = '';
  title = '';
  id = '';
  checked = false;
  value = '';
  placeholder = '';
  maxLength = 0;
  rows = 0;
  readonly doc: FakeDocument;

  constructor(tag: string, doc: FakeDocument) {
    this.tagName = tag.toUpperCase();
    this.doc = doc;
  }

  get textContent() {
    return this.textValue;
  }

  set textContent(value: string) {
    this.textValue = String(value);
    this.children = [];
  }

  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (...names: string[]) => {
        const next = new Set(tokens());
        for (const name of names) next.add(name);
        this.className = [...next].join(' ');
      },
      remove: (...names: string[]) => {
        const drop = new Set(names);
        this.className = tokens().filter((name) => !drop.has(name)).join(' ');
      },
      toggle: (name: string, force?: boolean) => {
        const has = tokens().includes(name);
        const want = force === undefined ? !has : Boolean(force);
        if (want) this.classList.add(name);
        else this.classList.remove(name);
        return want;
      },
      contains: (name: string) => tokens().includes(name),
    };
  }

  append(...nodes: FakeNode[]) {
    for (const node of nodes) {
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.children.push(node);
    }
  }

  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
    if (name === 'id') this.id = String(value);
  }

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
  }

  hasAttribute(name: string) {
    return this.attrs.has(name);
  }

  addEventListener(type: string, listener: (event: any) => void) {
    (this.listeners[type] ??= []).push(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((item) => item !== listener);
  }

  dispatch(type: string, init: Record<string, unknown> = {}) {
    const event: any = {
      type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
      stopPropagation() {},
      ...init,
    };
    for (const listener of [...(this.listeners[type] ?? [])]) listener(event);
    return event;
  }

  focus() {
    this.doc.activeElement = this;
    this.doc.focused.push(this);
  }

  contains(node: FakeNode): boolean {
    if (node === this) return true;
    return this.children.some((child: FakeNode): boolean => child.contains(node));
  }
}

export class FakeDocument {
  body: FakeNode;
  documentElement: FakeNode;
  activeElement: FakeNode | null = null;
  focused: FakeNode[] = [];
  listeners: Record<string, Array<(event: any) => void>> = {};

  constructor() {
    this.body = new FakeNode('body', this);
    this.documentElement = new FakeNode('html', this);
  }

  createElement(tag: string) {
    return new FakeNode(tag, this);
  }

  addEventListener(type: string, listener: (event: any) => void) {
    (this.listeners[type] ??= []).push(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((item) => item !== listener);
  }

  keydown(key: string, init: Record<string, unknown> = {}) {
    const event: any = {
      type: 'keydown',
      key,
      shiftKey: false,
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
      stopPropagation() {},
      ...init,
    };
    for (const listener of [...(this.listeners.keydown ?? [])]) listener(event);
    return event;
  }
}

export function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
  if (predicate(root)) out.push(root);
  for (const child of root.children) findAll(child, predicate, out);
  return out;
}

export function hasClass(node: FakeNode, name: string): boolean {
  return node.className.split(/\s+/).includes(name);
}

export function allText(node: FakeNode): string {
  return [node.textContent, ...node.children.map(allText)].join(' ');
}

export function findButton(root: FakeNode, label: string): FakeNode | undefined {
  return findAll(root, (node) => node.tagName === 'BUTTON' && node.textContent === label)[0];
}
