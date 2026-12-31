import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules(fakeGlobals) {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as TokenListsModule } from './src/inject/dom/modules/TokenLists.ts';
				export { default as MediaEncryptedModule } from './src/inject/dom/modules/MediaEncrypted.ts';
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
				name: 'token-media-stubs',
				setup(build) {
					const stubs = [
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/ownCollections$/, 'ownCollections'],
						[/DOMHooks$/, 'DOMHooks'],
						[/CanvasTaint$/, 'CanvasTaint'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							ownCollections: `export class LazyWeakMap extends WeakMap {}`,
							DOMHooks: `
								export const nativeElement = {
									getAttribute(n) { return this._raw?.[n] ?? null; },
									setAttribute(n, v) { this._raw[n] = String(v); },
									removeAttribute(n) { delete this._raw[n]; },
								};
							`,
							CanvasTaint: `export default class CanvasTaintModule {}`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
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

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

test('TokenListsModule mirrors iframe.sandbox operations through detached copies and page setAttribute', async () => {
	class FakeDOMTokenList {
		constructor(el, attr) {
			this._el = el;
			this._attr = attr;
		}
		_tokens() {
			const v = this._el._raw[this._attr];
			return v ? v.trim().split(/\s+/).filter(Boolean) : [];
		}
		get value() {
			return this._el._raw[this._attr] ?? '';
		}
		set value(v) {
			this._el._raw[this._attr] = String(v);
		}
		add(...items) {
			const set = new Set(this._tokens());
			for (const i of items) set.add(i);
			this._el._raw[this._attr] = [...set].join(' ');
		}
		remove(...items) {
			const drop = new Set(items);
			this._el._raw[this._attr] = this._tokens()
				.filter((t) => !drop.has(t))
				.join(' ');
		}
		toggle(token, force) {
			const set = new Set(this._tokens());
			const next = force ?? !set.has(token);
			if (next) set.add(token);
			else set.delete(token);
			this._el._raw[this._attr] = [...set].join(' ');
			return next;
		}
		replace(oldToken, newToken) {
			const tokens = this._tokens();
			const idx = tokens.indexOf(oldToken);
			if (idx === -1) return false;
			tokens[idx] = newToken;
			this._el._raw[this._attr] = tokens.join(' ');
			return true;
		}
	}
	class FakeNode {
		constructor(owner) {
			this._ownerDocument = owner;
		}
		get ownerDocument() {
			return this._ownerDocument;
		}
	}
	const pageWrites = [];
	class FakeElement extends FakeNode {
		constructor(name, owner) {
			super(owner);
			this._localName = name;
			this._raw = {};
			this._page = {};
		}
		get localName() {
			return this._localName;
		}
		getAttribute(n) {
			return this._page[n] ?? null;
		}
		setAttribute(n, v) {
			pageWrites.push([this, n, v]);
			this._page[n] = String(v);
		}
	}
	class FakeHTMLIFrameElement extends FakeElement {
		constructor(owner) {
			super('iframe', owner);
			this._list = new FakeDOMTokenList(this, 'sandbox');
		}
		get sandbox() {
			return this._list;
		}
	}
	class FakeDocument {
		createElement(name) {
			return name === 'iframe'
				? new FakeHTMLIFrameElement(this)
				: new FakeElement(name, this);
		}
	}
	const doc = new FakeDocument();
	const globals = {
		Node: FakeNode,
		Element: FakeElement,
		Document: FakeDocument,
		DOMTokenList: FakeDOMTokenList,
		HTMLIFrameElement: FakeHTMLIFrameElement,
	};
	const { TokenListsModule } = await loadModules(globals);
	const mod = new TokenListsModule({
		global: globals,
		getModule: () => proxyModule,
	});
	mod.apply();

	const iframe = new FakeHTMLIFrameElement(doc);
	iframe._page.sandbox = 'allow-scripts';
	const list = iframe.sandbox;
	assert.equal(list.value, 'allow-scripts');

	list.add('allow-forms');
	assert.equal(iframe._page.sandbox, 'allow-scripts allow-forms');

	assert.equal(list.toggle('allow-scripts', true), true);
	// No-op toggle does not trigger a page write
	const writesBefore = pageWrites.length;
	list.toggle('allow-scripts', true);
	assert.equal(pageWrites.length, writesBefore);

	assert.equal(list.replace('missing', 'x'), false);
	assert.equal(pageWrites.length, writesBefore);
	assert.equal(list.replace('allow-forms', 'allow-modals'), true);
	assert.equal(iframe._page.sandbox, 'allow-scripts allow-modals');

	list.value = 'allow-popups';
	assert.equal(iframe._page.sandbox, 'allow-popups');
});

test('MediaEncryptedModule hides initDataType and initData for trusted tainting events only', async () => {
	class FakeEvent {
		constructor(target, isTrusted) {
			this._target = target;
			this.isTrusted = isTrusted;
		}
		get target() {
			return this._target;
		}
	}
	class FakeMediaEncryptedEvent extends FakeEvent {
		constructor(target, isTrusted, type, data) {
			super(target, isTrusted);
			this._type = type;
			this._data = data;
		}
		get initDataType() {
			return this._type;
		}
		get initData() {
			return this._data;
		}
	}
	const global = {
		Event: FakeEvent,
		MediaEncryptedEvent: FakeMediaEncryptedEvent,
		ArrayBuffer,
	};
	const { MediaEncryptedModule } = await loadModules({
		Document: class {
			createElement() {}
		},
		Node: class {
			get ownerDocument() {
				return null;
			}
		},
		Element: class {
			get localName() {
				return '';
			}
		},
	});
	const canvasTaint = { taints: (el) => el?.crossOrigin === true };
	new MediaEncryptedModule({
		global,
		getModule: (cls) =>
			cls.name === 'CanvasTaintModule' ? canvasTaint : proxyModule,
	}).apply();

	const orig = new ArrayBuffer(8);
	// Trusted + tainting media -> empty string & cached zero-length ArrayBuffer
	const tainted = new FakeMediaEncryptedEvent(
		{ crossOrigin: true },
		true,
		'cenc',
		orig,
	);
	assert.equal(tainted.initDataType, '');
	assert.equal(tainted.initData.byteLength, 0);
	assert.equal(tainted.initData, tainted.initData);

	// Untrusted event keeps page-provided values
	const untrusted = new FakeMediaEncryptedEvent(
		{ crossOrigin: true },
		false,
		'cenc',
		orig,
	);
	assert.equal(untrusted.initDataType, 'cenc');
	assert.equal(untrusted.initData, orig);

	// Trusted same-origin media keeps values
	const safe = new FakeMediaEncryptedEvent(
		{ crossOrigin: false },
		true,
		'cenc',
		orig,
	);
	assert.equal(safe.initDataType, 'cenc');
	assert.equal(safe.initData, orig);
});
