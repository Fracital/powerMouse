import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleWithFakeDom() {
	class FakeNode {
		constructor() {
			this._childNodes = [];
			this._textContent = '';
		}
		get childNodes() {
			return this._childNodes;
		}
		set childNodes(v) {
			this._childNodes = v;
		}
		get textContent() {
			return this._textContent;
		}
		set textContent(v) {
			this._textContent = v;
		}
	}
	class FakeElement extends FakeNode {
		constructor(tag = 'div') {
			super();
			this.localName = tag;
			this.attrs = new Map();
			this.removed = false;
			this.replacedWith = null;
			this._children = [];
		}
		getAttribute(name) {
			return this.attrs.has(name) ? this.attrs.get(name) : null;
		}
		setAttribute(name, value) {
			this.attrs.set(name, String(value));
		}
		removeAttribute(name) {
			this.attrs.delete(name);
		}
		getAttributeNames() {
			return [...this.attrs.keys()];
		}
		prepend(node) {
			this._childNodes.unshift(node);
		}
		remove() {
			this.removed = true;
		}
		replaceWith(...nodes) {
			this.replacedWith = nodes;
		}
		querySelectorAll(selector) {
			if (selector === 'noscript') {
				return this._children.filter((el) => el.localName === 'noscript');
			}
			if (selector === '*') return this._children;
			return [];
		}
	}
	class FakeHTMLElement extends FakeElement {
		get nonce() {
			return this.attrs.get('nonce') ?? '';
		}
	}
	class FakeDocument {
		constructor() {
			this._head = new FakeElement('head');
			this._documentElement = new FakeElement('html');
			this._currentScript = null;
		}
		get head() {
			return this._head;
		}
		get documentElement() {
			return this._documentElement;
		}
		get currentScript() {
			return this._currentScript;
		}
		set currentScript(v) {
			this._currentScript = v;
		}
		createElement(tag) {
			return new FakeElement(tag);
		}
	}

	const saved = {};
	const patches = {
		Node: FakeNode,
		Element: FakeElement,
		HTMLElement: FakeHTMLElement,
		Document: FakeDocument,
	};
	for (const [k, v] of Object.entries(patches)) {
		saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
		Object.defineProperty(globalThis, k, {
			value: v,
			configurable: true,
			writable: true,
		});
	}
	try {
		const result = await esbuild.build({
			entryPoints: [path.resolve(root, 'src/inject/dom/sandbox.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			write: false,
		});
		const code = result.outputFiles[0].text;
		const mod = await import(
			'data:text/javascript;base64,' +
				Buffer.from(code).toString('base64') +
				`#${Math.random()}`
		);
		return { mod, FakeElement, FakeHTMLElement, FakeDocument };
	} finally {
		for (const [k, desc] of Object.entries(saved)) {
			if (desc) Object.defineProperty(globalThis, k, desc);
			else delete globalThis[k];
		}
	}
}

test('dom/sandbox: scriptPolicy, pageSandbox, runningNonce, and guardDocument', async () => {
	const { mod, FakeElement, FakeHTMLElement, FakeDocument } =
		await bundleWithFakeDom();

	assert.equal(
		mod.scriptPolicy('abc123'),
		"script-src 'nonce-abc123' 'wasm-unsafe-eval'",
	);

	const frame = new FakeElement('iframe');
	frame.setAttribute('__m_sandbox', 'allow-forms');
	assert.equal(mod.pageSandbox(frame, '__m_'), 'allow-forms');
	assert.equal(mod.pageSandbox(new FakeElement('iframe'), '__m_'), null);

	const doc = new FakeDocument();
	const script = new FakeHTMLElement('script');
	script.setAttribute('nonce', 'valid+nonce/123=');
	doc.currentScript = script;
	assert.equal(mod.runningNonce(doc), 'valid+nonce/123=');

	const nonce = mod.guardDocument(doc, 'inheritedNonce9');
	assert.equal(nonce, 'inheritedNonce9');
	assert.equal(mod.documentNonce(doc), 'inheritedNonce9');
	assert.equal(doc.head.childNodes.length, 1);
	assert.equal(
		doc.head.childNodes[0].getAttribute('http-equiv'),
		'Content-Security-Policy',
	);
	assert.equal(
		doc.head.childNodes[0].getAttribute('content'),
		"script-src 'nonce-inheritedNonce9' 'wasm-unsafe-eval'",
	);
	// Second call is idempotent.
	assert.equal(mod.guardDocument(doc, 'otherNonce'), 'inheritedNonce9');
	assert.equal(doc.head.childNodes.length, 1);

	// Generates random hex nonce when none inherited.
	const doc2 = new FakeDocument();
	const rand = mod.guardDocument(doc2);
	assert.match(rand, /^[0-9a-f]{32}$/);
});

test('dom/sandbox: textifyNoscript, serializeScripted, unwrapNoscript, and stripScripts', async () => {
	const { mod, FakeElement } = await bundleWithFakeDom();

	const container = new FakeElement('div');
	const ns = new FakeElement('noscript');
	ns._raw = '<img src=x>';
	ns.childNodes = [new FakeElement('img')];
	container._children = [ns];

	mod.textifyNoscript(container, (el) => el._raw ?? '');
	assert.equal(ns.textContent, '<img src=x>');

	const serialized = mod.serializeScripted(container, () => {
		return `<noscript>${ns.textContent}</noscript>`;
	});
	assert.equal(serialized, '<noscript><img src=x></noscript>');
	assert.equal(ns.textContent, '<img src=x>');

	mod.unwrapNoscript(container);
	assert.equal(ns.replacedWith.length, 1);
	assert.equal(ns.replacedWith[0].localName, 'img');

	// stripScripts removes <script>, on* handlers, and obfuscated javascript: URLs.
	const svg = new FakeElement('svg');
	const scriptEl = new FakeElement('script');
	const linkEl = new FakeElement('a');
	linkEl.setAttribute('onclick', 'alert(1)');
	linkEl.setAttribute('xlink:onload', 'alert(2)');
	linkEl.setAttribute('href', '  java\tscript:alert(3)');
	linkEl.setAttribute('data-safe', 'https://example.test');
	svg._children = [scriptEl, linkEl];

	mod.stripScripts(svg);
	assert.equal(scriptEl.removed, true);
	assert.equal(linkEl.getAttribute('onclick'), null);
	assert.equal(linkEl.getAttribute('xlink:onload'), null);
	assert.equal(linkEl.getAttribute('href'), null);
	assert.equal(linkEl.getAttribute('data-safe'), 'https://example.test');
});
