import test from "node:test";
import assert from "node:assert/strict";


class EventTargetStub {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, listener) { const set = this.listeners.get(type) || new Set(); set.add(listener); this.listeners.set(type, set); }
  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }
  dispatchEvent(event) { event.target ||= this; event.currentTarget = this; for (const listener of this.listeners.get(event.type) || []) listener.call(this, event); return true; }
}
class NodeStub extends EventTargetStub {
  constructor(type, name, document = null) { super(); this.nodeType = type; this.nodeName = name; this.ownerDocument = document; this.parentNode = null; this.childNodes = []; }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes.at(-1) || null; }
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, before) { child.parentNode?.removeChild?.(child); const index = before ? this.childNodes.indexOf(before) : -1; if (index < 0) this.childNodes.push(child); else this.childNodes.splice(index, 0, child); child.parentNode = this; return child; }
  removeChild(child) { const index = this.childNodes.indexOf(child); if (index >= 0) this.childNodes.splice(index, 1); child.parentNode = null; return child; }
  get textContent() { return this.nodeType === 3 ? this.nodeValue || "" : this.childNodes.map((child) => child.textContent).join(""); }
  set textContent(value) { this.childNodes = []; if (value && this.ownerDocument) this.appendChild(this.ownerDocument.createTextNode(String(value))); }
  dispatchEvent(event) { super.dispatchEvent(event); if (event.bubbles !== false) this.parentNode?.dispatchEvent?.(event); return true; }
}
class ElementStub extends NodeStub {
  constructor(name, document) { super(1, String(name).toUpperCase(), document); this.tagName = this.nodeName; this.namespaceURI = "http://www.w3.org/1999/xhtml"; this.attributes = new Map(); this.style = { setProperty() {}, removeProperty() {} }; this.dataset = {}; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  removeAttribute(name) { this.attributes.delete(name); }
  hasAttribute(name) { return this.attributes.has(name); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  contains(node) { return node === this || this.childNodes.some((child) => child.contains?.(node)); }
  focus() {}
  blur() {}
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  click() { this.dispatchEvent({ type: "click", bubbles: true, preventDefault() {}, stopPropagation() { this.bubbles = false; } }); }
}

function installDom() {
  const window = new EventTargetStub();
  const document = new NodeStub(9, "#document");
  document.defaultView = window;
  document.createElement = (name) => new ElementStub(name, document);
  document.createElementNS = (_ns, name) => new ElementStub(name, document);
  document.createTextNode = (value) => Object.assign(new NodeStub(3, "#text", document), { nodeValue: String(value) });
  document.documentElement = document.createElement("html"); document.body = document.createElement("body"); document.appendChild(document.documentElement); document.documentElement.appendChild(document.body);
  const container = document.createElement("div"); document.body.appendChild(container);
  Object.assign(window, { document, location: new URL("https://app.bizzios.com/dashboard/tax"), HTMLElement: ElementStub, HTMLIFrameElement: class extends ElementStub {}, SVGElement: ElementStub, Element: ElementStub, Node: NodeStub, getComputedStyle: () => ({ getPropertyValue: () => "", overflow: "visible" }), requestAnimationFrame: (fn) => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), setTimeout, clearTimeout, scrollTo() {} });
  Object.assign(globalThis, { window, document, HTMLElement: ElementStub, HTMLIFrameElement: window.HTMLIFrameElement, SVGElement: ElementStub, Element: ElementStub, Node: NodeStub, IS_REACT_ACT_ENVIRONMENT: true, CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; this.bubbles = false; } } });
  return container;
}


test('mounted import progress polls to completion and reloads once', async () => {
  const container = installDom();
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { createServer } = await import('vite');
  let reloads = 0;
  globalThis.__importProgressResponses = [
    { active: true, status: 'running', stage: 'transactions', completed: 1, total: 8, revision: 'running' },
    { active: false, status: 'complete', revision: 'done' },
  ];
  const server = await createServer({ configFile: false, server: { middlewareMode: true }, plugins: [{
    name: 'mock-import-progress-transport', enforce: 'pre',
    resolveId(id) {
      if (id.endsWith('/utils/safeFetch.js') || id === '../utils/safeFetch.js') return '\0import-progress-fetch';
      if (id.endsWith('/modules/moduleSessionCache.js')) return '\0import-progress-session';
    },
    load(id) {
      if (id === '\0import-progress-fetch') return 'export const apiUrl = x => x; export async function safeFetch(){ return { progress: globalThis.__importProgressResponses.shift() }; }';
      if (id === '\0import-progress-session') return 'export const moduleSessionIdentity = () => "session-a";';
    },
  }] });
  const originalTimeout = globalThis.setTimeout;
  const polls = [];
  globalThis.setTimeout = (fn, ms, ...args) => ms === 4000 || ms === 30000 ? (polls.push(fn), 999999) : originalTimeout(fn, ms, ...args);
  const root = createRoot(container);
  try {
    const { default: useProgress } = await server.ssrLoadModule('/src/hooks/useQuickBooksImportProgress.js');
    function Harness() {
      const { progress } = useProgress({ businessId: 'business-a', enabled: true, onComplete: () => { reloads++; } });
      return createElement('div', null, progress?.active ? 'Importing' : progress?.status || 'Opening');
    }
    await act(async () => { root.render(createElement(Harness)); });
    assert.equal(container.textContent, 'Importing');
    assert.equal(reloads, 0);
    await act(async () => { await polls.shift()(); });
    assert.equal(container.textContent, 'complete');
    assert.equal(reloads, 1);
  } finally {
    await act(async () => root.unmount());
    globalThis.setTimeout = originalTimeout;
    delete globalThis.__importProgressResponses;
    await server.close();
  }
});

test('saved tax overview uses routine update copy while first import and failures retain their status', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { createServer } = await import('vite');
  const server = await createServer({ configFile: false, esbuild: { jsx: 'automatic' }, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, hmr: false } });
  try {
    const { default: Progress } = await server.ssrLoadModule('/src/components/common/QuickBooksImportProgress.jsx');
    const progress = { active: true, status: 'running', stage: 'tax_classification', unit: 'transactions', total: 1396, completed: 0 };
    const render = (props) => renderToStaticMarkup(createElement(Progress, props));
    const initial = render({ progress });
    assert.match(initial, /Classifying your expenses/);
    assert.match(initial, /transactions processed/);
    for (const stage of ['tax_classification', 'tax_overview']) {
      const update = render({ progress: { ...progress, stage }, hasSavedOverview: true, compact: true });
      assert.match(update, /Updating your deductions/);
      assert.match(update, /saved deductions and answers remain available/);
      assert.doesNotMatch(update, /Classifying your expenses|transactions processed|tens of minutes/);
    }
    assert.match(render({ progress: { active: false, status: 'failed', stage: 'tax_classification' }, hasSavedOverview: true }), /Expense classification needs attention/);
    assert.equal(render({ progress: { active: false, status: 'complete' }, hasSavedOverview: true }), '');
  } finally { await server.close(); }
});
