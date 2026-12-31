import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCloneNode(fakeGlobals) {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					isHTMLTemplate,
					isHTMLFrame,
					isScriptElement,
					templateContentDocument,
					holderLike,
					releaseMarkup,
					closeNoscripts,
				} from './src/inject/dom/cloneNode.ts';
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
				name: 'clone-node-stubs',
				setup(build) {
					build.onResolve({ filter: /ownCollections$/ }, () => ({
						path: 'ownCollections',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /trusted$/ }, () => ({
						path: 'trusted',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /namespaces$/ }, () => ({
						path: 'namespaces',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'ownCollections') {
							return {
								loader: 'js',
								contents: `
									export class LazyWeakMap extends WeakMap {}
									export class LazyWeakSet extends WeakSet {}
								`,
							};
						}
						if (args.path === 'trusted') {
							return {
								loader: 'js',
								contents: `
									export function asParsed(el, fn) { return fn(); }
									export function trustedHTML(s) { return s; }
								`,
							};
						}
						if (args.path === 'namespaces') {
							return {
								loader: 'js',
								contents: `
									export const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
									export const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
								`,
							};
						}
						return { loader: 'js', contents: '' };
					});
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

const HTML = 'http://www.w3.org/1999/xhtml';
const SVG = 'http://www.w3.org/2000/svg';
const MATHML = 'http://www.w3.org/1998/Math/MathML';

function makeFakeDOM() {
	class FakeNode {
		constructor(type, owner = null) {
			this._nodeType = type;
			this._ownerDocument = owner;
			this._children = [];
			this._parentNode = null;
			this._text = '';
		}
		get nodeType() {
			return this._nodeType;
		}
		get ownerDocument() {
			return this._ownerDocument;
		}
		get parentNode() {
			return this._parentNode;
		}
		get childNodes() {
			return this._children;
		}
		get firstChild() {
			return this._children[0] ?? null;
		}
		get nextSibling() {
			if (!this._parentNode) return null;
			const i = this._parentNode._children.indexOf(this);
			return i >= 0 ? (this._parentNode._children[i + 1] ?? null) : null;
		}
		get textContent() {
			return this._text;
		}
		set textContent(v) {
			this._text = String(v);
			this._innerHTML = String(v);
			this._children = [];
		}
		appendChild(child) {
			child._parentNode = this;
			this._children.push(child);
			return child;
		}
		removeChild(child) {
			const i = this._children.indexOf(child);
			if (i >= 0) this._children.splice(i, 1);
			child._parentNode = null;
			return child;
		}
		cloneNode() {
			return this;
		}
	}
	class FakeDocumentFragment extends FakeNode {
		constructor(owner = null) {
			super(11, owner);
		}
		querySelectorAll(sel) {
			return queryAll(this, sel);
		}
		querySelector(sel) {
			return queryAll(this, sel)[0] ?? null;
		}
	}
	class FakeElement extends FakeNode {
		constructor(name, ns = HTML, owner = null) {
			super(1, owner);
			this._localName = name;
			this._ns = ns;
			this._attrs = {};
			this._innerHTML = '';
		}
		get localName() {
			return this._localName;
		}
		get namespaceURI() {
			return this._ns;
		}
		get attributes() {
			return [];
		}
		get innerHTML() {
			return this._innerHTML;
		}
		set innerHTML(v) {
			this._innerHTML = v;
		}
		getAttributeNames() {
			return Object.keys(this._attrs);
		}
		getAttribute(n) {
			return this._attrs[n] ?? null;
		}
		getAttributeNS(_ns, n) {
			return this._attrs[n] ?? null;
		}
		getAttributeNodeNS() {
			return null;
		}
		hasAttribute(n) {
			return n in this._attrs;
		}
		setAttribute(n, v) {
			this._attrs[n] = String(v);
		}
		setAttributeNode() {}
		removeAttribute(n) {
			delete this._attrs[n];
		}
		querySelectorAll(sel) {
			return queryAll(this, sel);
		}
		querySelector(sel) {
			return queryAll(this, sel)[0] ?? null;
		}
	}
	class FakeHTMLTemplateElement extends FakeElement {
		constructor(owner = null, content = new FakeDocumentFragment(owner)) {
			super('template', HTML, owner);
			this._content = content;
		}
		get content() {
			return this._content;
		}
	}
	class FakeDocument extends FakeNode {
		constructor() {
			super(9, null);
		}
		get compatMode() {
			return 'CSS1Compat';
		}
		createElement(name) {
			return new FakeElement(name, HTML, this);
		}
		createElementNS(ns, name) {
			return name === 'template' && ns === HTML
				? new FakeHTMLTemplateElement(this)
				: new FakeElement(name, ns, this);
		}
		adoptNode(n) {
			return n;
		}
		querySelectorAll(sel) {
			return queryAll(this, sel);
		}
	}
	function queryAll(root, sel) {
		const tags = new Set(sel.split(',').map((s) => s.trim().toLowerCase()));
		const out = [];
		const walk = (n) => {
			for (const c of n._children) {
				if (c._nodeType === 1) {
					if (tags.has(c._localName)) out.push(c);
					walk(c);
				}
			}
		};
		walk(root);
		return out;
	}
	const globals = {
		Node: FakeNode,
		Element: FakeElement,
		Document: FakeDocument,
		DocumentFragment: FakeDocumentFragment,
		HTMLTemplateElement: FakeHTMLTemplateElement,
		document: new FakeDocument(),
	};
	return { globals, FakeDocument, FakeElement, FakeHTMLTemplateElement };
}

test('cloneNode predicates check namespace and tag, and templateContentDocument handles null content', async () => {
	const { globals, FakeDocument, FakeElement, FakeHTMLTemplateElement } =
		makeFakeDOM();
	const {
		isHTMLTemplate,
		isHTMLFrame,
		isScriptElement,
		templateContentDocument,
		holderLike,
	} = await loadCloneNode(globals);

	const doc = new FakeDocument();
	const inert = new FakeDocument();
	const htmlTpl = new FakeHTMLTemplateElement(doc);
	const svgTpl = new FakeElement('template', SVG, doc);
	const htmlFrame = new FakeElement('iframe', HTML, doc);
	const svgFrame = new FakeElement('iframe', SVG, doc);
	const htmlScript = new FakeElement('script', HTML, doc);
	const svgScript = new FakeElement('script', SVG, doc);
	const mathScript = new FakeElement('script', MATHML, doc);

	assert.equal(isHTMLTemplate(htmlTpl), true);
	assert.equal(isHTMLTemplate(svgTpl), false);
	assert.equal(isHTMLTemplate(null), false);
	assert.equal(isHTMLFrame(htmlFrame), true);
	assert.equal(isHTMLFrame(svgFrame), false);
	assert.equal(isScriptElement(htmlScript), true);
	assert.equal(isScriptElement(svgScript), true);
	assert.equal(isScriptElement(mathScript), false);

	// Null content (removed frame) falls back to template's ownerDocument
	const detachedTpl = new FakeHTMLTemplateElement(doc, null);
	assert.equal(templateContentDocument(detachedTpl), doc);

	// MathML annotation-xml copies encoding attribute
	const ann = new FakeElement('annotation-xml', MATHML, doc);
	ann.setAttribute('encoding', 'text/html');
	const holder = holderLike(inert, ann);
	assert.equal(holder.namespaceURI, MATHML);
	assert.equal(holder.localName, 'annotation-xml');
	assert.equal(holder.getAttribute('encoding'), 'text/html');
});

test('closeNoscripts clears breakout noscripts including inside templates', async () => {
	const { globals, FakeDocument, FakeElement, FakeHTMLTemplateElement } =
		makeFakeDOM();
	const { closeNoscripts } = await loadCloneNode(globals);

	const doc = new FakeDocument();
	const root = new FakeElement('div', HTML, doc);
	const safe = new FakeElement('noscript', HTML, doc);
	safe._innerHTML = '<p>safe</p>';
	const tpl = new FakeHTMLTemplateElement(doc);
	const bad = new FakeElement('noscript', HTML, doc);
	bad._innerHTML = '<style></NoScRiPt><img src=x onerror=alert(1)>';
	tpl.content.appendChild(bad);
	root.appendChild(safe);
	root.appendChild(tpl);

	assert.equal(closeNoscripts(root), true);
	assert.equal(safe._innerHTML, '<p>safe</p>');
	assert.equal(bad._innerHTML, '');
	assert.equal(closeNoscripts(root), false);
});

test('releaseMarkup strips source media and detaches source/img nodes including in templates', async () => {
	const { globals, FakeDocument, FakeElement, FakeHTMLTemplateElement } =
		makeFakeDOM();
	const { releaseMarkup } = await loadCloneNode(globals);

	const doc = new FakeDocument();
	const root = new FakeElement('div', HTML, doc);
	const pic = new FakeElement('picture', HTML, doc);
	const src = new FakeElement('source', HTML, doc);
	src.setAttribute('media', '(min-width: 800px)');
	const img = new FakeElement('img', HTML, doc);
	pic.appendChild(src);
	pic.appendChild(img);
	const tpl = new FakeHTMLTemplateElement(doc);
	const tplImg = new FakeElement('img', HTML, doc);
	tpl.content.appendChild(tplImg);
	root.appendChild(pic);
	root.appendChild(tpl);

	releaseMarkup(root);
	assert.equal(src.getAttribute('media'), null);
	assert.equal(src.parentNode, null);
	assert.equal(img.parentNode, null);
	assert.equal(tplImg.parentNode, null);
});
