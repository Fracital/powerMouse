import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { markupMembers } from './src/inject/dom/markupMembers.ts';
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
				name: 'markup-members-stubs',
				setup(build) {
					const stubs = [
						[/\.\.\/trusted$/, 'trusted'],
						[/\.\/cloneNode$/, 'cloneNode'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							trusted: `export function trustedHTML(v) { return 'trusted:' + v; }`,
							cloneNode: `
								export default function cloneRawNode(n) { return n; }
								export function closeNoscripts(s) { return s; }
								export function createHTMLElement(_d, tag) { return { localName: tag }; }
								export function holderLike(el) { return el; }
								export function inertDocumentOf(doc) { return doc._inert ?? doc; }
								export function inertHTMLDocument() { return null; }
								export function isHTMLTemplate() { return false; }
								export function isScriptElement() { return false; }
								export function parseHTMLFragmentIn(markup) { return { markup }; }
								export function releaseMarkup(s) { return s; }
							`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

class FakeNode {
	constructor(nodeType = 1, parentNode = null) {
		this._nodeType = nodeType;
		this._parentNode = parentNode;
		this._children = [];
		this._textContent = '';
		this._ownerDocument = null;
	}
	get nodeType() {
		return this._nodeType;
	}
	get parentNode() {
		return this._parentNode;
	}
	get firstChild() {
		return this._children[0] ?? null;
	}
	get nextSibling() {
		if (!this._parentNode) return null;
		const i = this._parentNode._children.indexOf(this);
		return i === -1 ? null : (this._parentNode._children[i + 1] ?? null);
	}
	get textContent() {
		return this._textContent;
	}
	set textContent(v) {
		this._textContent = v;
	}
	get ownerDocument() {
		return this._ownerDocument;
	}
	appendChild(child) {
		child._parentNode = this;
		this._children.push(child);
		return child;
	}
	getRootNode() {
		return this._root ?? this;
	}
}

class FakeElement extends FakeNode {
	constructor(localName = 'div', parentNode = null) {
		super(1, parentNode);
		this._localName = localName;
		this._namespaceURI = 'http://www.w3.org/1999/xhtml';
		this._shadowRoot = null;
		this._innerHTML = '';
	}
	get namespaceURI() {
		return this._namespaceURI;
	}
	get localName() {
		return this._localName;
	}
	get shadowRoot() {
		return this._shadowRoot;
	}
	get innerHTML() {
		return this._innerHTML;
	}
	set innerHTML(v) {
		this._innerHTML = v;
	}
	attachShadow() {
		const sr = new FakeNode(11);
		sr._host = this;
		this._shadowRoot = sr;
		return sr;
	}
	getAttribute() {
		return null;
	}
	getAttributeNS() {
		return null;
	}
	hasAttribute() {
		return false;
	}
	hasAttributeNS() {
		return false;
	}
	removeAttribute() {}
	removeAttributeNS() {}
}

test('markupMembers handles parserOptions, notes, unsafe rewrite, no-parent guard, and safe insertion', async () => {
	const { markupMembers } = await loadModule();

	const rewriteCalls = [];
	const nativeCalls = [];
	const insertCalls = [];
	let sweepCount = 0;

	const appendHTML = function (...args) {
		nativeCalls.push(['appendHTML', this, args]);
		if (this._localName === 'div' && this._inertCopy) {
			const child = new FakeElement('span');
			this.appendChild(child);
		}
	};
	const appendHTMLUnsafe = function (...args) {
		nativeCalls.push(['appendHTMLUnsafe', this, args]);
		return 'native-result';
	};
	const beforeHTMLUnsafe = function (...args) {
		nativeCalls.push(['beforeHTMLUnsafe', this, args]);
		return 'before-result';
	};

	const inertDoc = {
		createTextNode: () => new FakeNode(3),
		createElement: (tag) => new FakeElement(tag),
	};
	const doc = { _inert: inertDoc };

	const inserts = Array.from(
		{ length: 15 },
		(_, idx) =>
			function (...args) {
				insertCalls.push([idx, this, args]);
			},
	);

	const api = markupMembers({
		client: {
			global: { document: doc },
			sweepFrames: () => sweepCount++,
			trustedValue: (v, kind, sink) => {
				if (v === 'BLOCK') return null;
				return `${kind}:${sink}:${v}`;
			},
		},
		rewrite: (markup, context, scripts) => {
			rewriteCalls.push({
				markup,
				tag: context?.localName,
				hasScripts: !!scripts,
			});
			return `rw(${markup})`;
		},
		natives: [appendHTML, appendHTMLUnsafe, beforeHTMLUnsafe],
		ends: [3, 3, 3],
		inserts,
		shadowHost: function () {
			return this._host ?? null;
		},
		contentOf: function () {
			return this;
		},
		importNode: function (node) {
			const copy = new FakeElement(node.localName);
			copy._inertCopy = true;
			return copy;
		},
		nativeNode: FakeNode.prototype,
		nativeElement: FakeElement.prototype,
	});

	// parserOptions
	assert.deepEqual(api.parserOptions(null), { options: null, scripts: false });
	assert.deepEqual(api.parserOptions(42), { options: 42, scripts: false });
	const optsNoSan = api.parserOptions({ runScripts: true });
	assert.equal(optsNoSan.scripts, true);
	assert.equal(optsNoSan.options.runScripts, true);
	assert.equal(Object.getPrototypeOf(optsNoSan.options), null);
	const optsWithSan = api.parserOptions({ runScripts: true, sanitizer: {} });
	assert.equal(optsWithSan.scripts, false);
	assert.equal(optsWithSan.options.runScripts, false);
	assert.deepEqual(optsWithSan.options.sanitizer, {});

	// notes distinguishes shadow tree vs document tree
	const host = new FakeElement('div');
	const sr = host.attachShadow();
	const shadowNode = new FakeElement('p');
	shadowNode._root = sr;
	assert.equal(api.notes(shadowNode, optsNoSan.options).shadow, true);
	assert.equal(api.notes(host, optsNoSan.options).shadow, false);

	// Foreign receiver / missing args / symbol arg pass directly to native
	const textNode = new FakeNode(3);
	api.member(appendHTML, textNode, ['<b>x</b>']);
	assert.equal(nativeCalls[0][0], 'appendHTML');
	api.member(appendHTML, host, []);
	assert.equal(nativeCalls[1][0], 'appendHTML');
	api.member(appendHTML, host, [Symbol('s')]);
	assert.equal(nativeCalls[2][0], 'appendHTML');

	// appendHTMLUnsafe rewrites markup, passes trustedHTML, sweeps frames
	const res = api.member(appendHTMLUnsafe, host, [
		'<p>hi</p>',
		{ runScripts: true },
	]);
	assert.equal(res, 'native-result');
	assert.equal(rewriteCalls.length, 1);
	assert.equal(
		rewriteCalls[0].markup,
		'TrustedHTML:Element appendHTMLUnsafe:<p>hi</p>',
	);
	assert.equal(rewriteCalls[0].hasScripts, true);
	assert.equal(
		nativeCalls[3][2][0],
		'trusted:rw(TrustedHTML:Element appendHTMLUnsafe:<p>hi</p>)',
	);
	assert.equal(sweepCount, 1);

	// Blocked by Trusted Types returns undefined without calling native
	const beforeCount = nativeCalls.length;
	assert.equal(api.member(appendHTMLUnsafe, host, ['BLOCK']), undefined);
	assert.equal(nativeCalls.length, beforeCount);

	// beforeHTMLUnsafe on detached element passes empty string to native
	api.member(beforeHTMLUnsafe, host, ['<i>x</i>']);
	assert.equal(nativeCalls[4][0], 'beforeHTMLUnsafe');
	assert.equal(nativeCalls[4][2][0], '');

	// Safe appendHTML parses into inert shell and forwards resulting nodes via inserts
	api.member(appendHTML, host, ['<span>safe</span>']);
	assert.equal(insertCalls.length, 1);
	assert.equal(insertCalls[0][0], 0);
	assert.equal(insertCalls[0][1], host);
	assert.equal(insertCalls[0][2][0].localName, 'span');
	assert.equal(sweepCount, 2);
});
