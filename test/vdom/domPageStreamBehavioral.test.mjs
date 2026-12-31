import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPageStream(fakeGlobals) {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					default as PageStream,
					readMarkup,
					rootOf,
					hasBody,
					empty,
					now,
				} from './src/inject/dom/pageStream.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'page-stream-stubs',
				setup(build) {
					build.onResolve({ filter: /trusted$/ }, () => ({
						path: 'trusted',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						loader: 'js',
						contents: `export function trustedHTML(s) { return s; }`,
					}));
				},
			},
		],
	});
	const saved = new Map();
	for (const [k, v] of Object.entries(fakeGlobals)) {
		saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
		Object.defineProperty(globalThis, k, {
			value: v,
			configurable: true,
			writable: true,
		});
	}
	try {
		return await import(
			`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
		);
	} finally {
		for (const [k, desc] of saved) {
			if (desc) Object.defineProperty(globalThis, k, desc);
			else delete globalThis[k];
		}
	}
}

function makeFakeDOM(docState = { readyState: 'loading' }) {
	class FakeNode {
		constructor(type, value = '') {
			this._nodeType = type;
			this._nodeValue = value;
			this._children = [];
			this._parent = null;
		}
		get nodeType() {
			return this._nodeType;
		}
		get firstChild() {
			return this._children[0] ?? null;
		}
		get lastChild() {
			return this._children.at(-1) ?? null;
		}
		get nextSibling() {
			if (!this._parent) return null;
			const i = this._parent._children.indexOf(this);
			return i >= 0 ? (this._parent._children[i + 1] ?? null) : null;
		}
		get nodeValue() {
			return this._nodeValue;
		}
		appendChild(child) {
			if (child._parent) child._parent.removeChild(child);
			child._parent = this;
			this._children.push(child);
			return child;
		}
		removeChild(child) {
			const i = this._children.indexOf(child);
			if (i >= 0) this._children.splice(i, 1);
			child._parent = null;
			return child;
		}
		cloneNode() {
			const copy = new FakeElement(this._localName, this._ns);
			copy._attrs = { ...this._attrs };
			return copy;
		}
	}
	class FakeCharacterData extends FakeNode {
		deleteData(offset, count) {
			this._nodeValue =
				this._nodeValue.slice(0, offset) +
				this._nodeValue.slice(offset + count);
		}
	}
	class FakeElement extends FakeNode {
		constructor(name, ns = 'http://www.w3.org/1999/xhtml') {
			super(1);
			this._localName = name;
			this._ns = ns;
			this._attrs = {};
		}
		get localName() {
			return this._localName;
		}
		get namespaceURI() {
			return this._ns;
		}
		get childElementCount() {
			return this._children.filter((c) => c._nodeType === 1).length;
		}
		getAttributeNames() {
			return Object.keys(this._attrs);
		}
		removeAttribute(name) {
			delete this._attrs[name];
		}
		replaceChildren(...nodes) {
			for (const c of this._children) c._parent = null;
			this._children = [];
			for (const n of nodes) this.appendChild(n);
		}
		getElementsByTagName() {
			const out = [];
			const walk = (n) => {
				for (const c of n._children) {
					if (c._nodeType === 1) {
						out.push(c);
						walk(c);
					}
				}
			};
			walk(this);
			return new FakeHTMLCollection(out);
		}
	}
	class FakeHTMLCollection {
		constructor(items) {
			this._items = items;
		}
		get length() {
			return this._items.length;
		}
	}
	class FakeDocumentType extends FakeNode {
		constructor(name) {
			super(10);
			this._name = name;
		}
		get name() {
			return this._name;
		}
	}
	class FakeDocument extends FakeNode {
		constructor() {
			super(9);
			this._doctype = null;
			this._root = null;
			this._body = null;
			this._opened = false;
			this._written = [];
			this._closed = false;
		}
		get documentElement() {
			return this._root;
		}
		get body() {
			return this._body;
		}
		get doctype() {
			return this._doctype;
		}
		get readyState() {
			return docState.readyState;
		}
		createElement(name) {
			return new FakeElement(name);
		}
		createTextNode(text) {
			return new FakeCharacterData(3, text);
		}
		open() {
			this._opened = true;
		}
		write(chunk) {
			this._written.push(chunk);
		}
		close() {
			this._closed = true;
		}
	}
	class FakePerformance {
		now() {
			return 42;
		}
	}
	const globals = {
		Node: FakeNode,
		CharacterData: FakeCharacterData,
		Element: FakeElement,
		HTMLCollection: FakeHTMLCollection,
		DocumentType: FakeDocumentType,
		Document: FakeDocument,
		Performance: FakePerformance,
		performance: new FakePerformance(),
		document: new FakeDocument(),
	};
	return { globals, FakeDocument, FakeElement, FakeDocumentType };
}

test('readMarkup parses length-prefixed JSON records split across chunks and handles errors', async () => {
	const { globals } = makeFakeDOM({ readyState: 'complete' });
	const rec1 = JSON.stringify(['<div>hi</div>', { s: 1 }, null, { m: 1 }]);
	const rec2 = JSON.stringify(['<p>ok</p>', null, [10, 20]]);
	const wire = `${rec1.length}\n${rec1}${rec2.length}\n${rec2}`;
	const bytes = new TextEncoder().encode(wire);
	const chunks = [
		bytes.subarray(0, 2),
		bytes.subarray(2, 12),
		bytes.subarray(12),
	];
	let idx = 0;
	const stream = new ReadableStream({
		pull(controller) {
			if (idx < chunks.length) controller.enqueue(chunks[idx++]);
			else controller.close();
		},
	});
	globals.fetch = async (url) => {
		if (url.includes('fail')) return new Response('err', { status: 500 });
		return new Response(stream, { status: 200 });
	};

	const { readMarkup, now } = await loadPageStream(globals);
	assert.equal(now(), 42);

	const fed = [];
	let waited = false;
	const gate = Promise.resolve().then(() => {
		waited = true;
	});
	await readMarkup('https://proxy.example/m', gate, (...args) => {
		assert.equal(waited, true);
		fed.push(args);
	});
	assert.deepEqual(fed, [
		['<div>hi</div>', { s: 1 }, null, false, { m: 1 }],
		['<p>ok</p>', null, [10, 20], true, null],
	]);

	// HTTP failure sends terminal empty feed without throwing
	const errFed = [];
	await readMarkup('https://proxy.example/fail', undefined, (...args) =>
		errFed.push(args),
	);
	assert.deepEqual(errFed, [['', null, null, true, null]]);
});

test('PageStream: takeWhole copies small document in one call and helpers delegate', async () => {
	const { globals, FakeDocument, FakeElement, FakeDocumentType } =
		makeFakeDOM();
	const { PageStream, rootOf, hasBody, empty } = await loadPageStream(globals);

	const doc = new FakeDocument();
	doc._doctype = new FakeDocumentType('html');
	const root = new FakeElement('html');
	const head = new FakeElement('head');
	const body = new FakeElement('body');
	root.appendChild(head);
	root.appendChild(body);
	doc._root = root;
	doc._body = body;
	doc.appendChild(root);

	assert.equal(rootOf(doc), root);
	assert.equal(hasBody(doc), true);

	const copied = [];
	const ps = new PageStream(
		doc,
		(holder, shallow) => {
			copied.push({ children: holder._children.length, shallow });
			return '<html><head></head><body></body></html>';
		},
		() => false,
		true,
	);
	assert.equal(ps.done, false);
	assert.equal(
		ps.takeWhole(),
		'<!DOCTYPE html><html><head></head><body></body></html>',
	);
	assert.equal(ps.done, true);
	assert.deepEqual(copied, [{ children: 1, shallow: false }]);

	// Calling takeWhole again returns null
	assert.equal(ps.takeWhole(), null);

	// empty() clears element children
	empty(root);
	assert.equal(root._children.length, 0);
});
