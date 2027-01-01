import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTokenLists() {
	globalThis.Document ??= class Document {
		createElement() {
			return null;
		}
	};
	globalThis.Node ??= class Node {
		get ownerDocument() {
			return null;
		}
	};
	globalThis.Element ??= class Element {
		get localName() {
			return '';
		}
	};
	globalThis.HTMLIFrameElement ??= class HTMLIFrameElement {
		get sandbox() {
			return this.__list;
		}
	};
	const built = await esbuild.build({
		stdin: {
			contents: `export { default as TokenListsModule } from './src/inject/dom/modules/TokenLists.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
		plugins: [
			{
				name: 'stub-token-deps',
				setup(build) {
					const stubs = new Map([
						[
							'../../Module',
							`export default class Module { constructor(client) { this.client = client; } }`,
						],
						['../../modules/Proxy', `export default class ProxyModule {}`],
						[
							'./DOMHooks',
							`export const nativeElement = {
								getAttribute(name) { return this.__attrs.get(name) ?? null; },
								setAttribute(name, val) { this.__attrs.set(name, String(val)); },
								removeAttribute(name) { this.__attrs.delete(name); },
							};`,
						],
					]);
					build.onResolve({ filter: /.*/ }, (args) =>
						stubs.has(args.path)
							? { path: `stub:${args.path}`, namespace: 'stub' }
							: null,
					);
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs.get(args.path.slice('stub:'.length)),
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('TokenListsModule proxies iframe sandbox token list operations onto a detached copy and syncs back via setAttribute', async () => {
	class FakeTokenList {
		constructor(el) {
			this._el = el;
		}
		_tokens() {
			const raw = this._el.__attrs.get('sandbox') ?? '';
			return raw ? raw.split(/\s+/).filter(Boolean) : [];
		}
		get value() {
			return this._el.__attrs.get('sandbox') ?? '';
		}
		set value(v) {
			this._el.__attrs.set('sandbox', String(v));
		}
		add(...items) {
			const set = new Set(this._tokens());
			for (const item of items) set.add(item);
			this._el.__attrs.set('sandbox', [...set].join(' '));
		}
		remove(...items) {
			const set = new Set(this._tokens());
			for (const item of items) set.delete(item);
			this._el.__attrs.set('sandbox', [...set].join(' '));
		}
		toggle(item) {
			const set = new Set(this._tokens());
			const has = set.has(item);
			if (has) set.delete(item);
			else set.add(item);
			this._el.__attrs.set('sandbox', [...set].join(' '));
			return !has;
		}
		replace(oldToken, newToken) {
			const set = new Set(this._tokens());
			if (!set.has(oldToken)) return false;
			set.delete(oldToken);
			set.add(newToken);
			this._el.__attrs.set('sandbox', [...set].join(' '));
			return true;
		}
	}

	const pageWrites = [];
	const doc = {
		createElement() {
			const el = { __attrs: new Map() };
			el.__list = new FakeTokenList(el);
			return el;
		},
	};
	globalThis.Document ??= class Document {
		createElement() {
			return null;
		}
	};
	globalThis.Node ??= class Node {
		get ownerDocument() {
			return null;
		}
	};
	globalThis.Element ??= class Element {
		get localName() {
			return '';
		}
	};
	globalThis.HTMLIFrameElement ??= class HTMLIFrameElement {
		get sandbox() {
			return this.__list;
		}
	};
	globalThis.Document.prototype.createElement = doc.createElement;
	Object.defineProperty(globalThis.Node.prototype, 'ownerDocument', {
		get() {
			return doc;
		},
		configurable: true,
	});
	Object.defineProperty(globalThis.Element.prototype, 'localName', {
		get() {
			return 'iframe';
		},
		configurable: true,
	});

	class Element {
		constructor() {
			this.__attrs = new Map();
		}
		getAttribute(name) {
			return this.__attrs.get(name) ?? null;
		}
		setAttribute(name, value) {
			pageWrites.push([name, String(value)]);
			this.__attrs.set(name, String(value));
		}
	}
	class HTMLIFrameElement extends Element {
		get sandbox() {
			return this.__list;
		}
	}
	const { TokenListsModule } = await loadTokenLists();

	const proxyModule = {
		wrapFunction: (orig, handler) =>
			function (...args) {
				return handler(orig, this, args);
			},
	};
	const client = {
		getModule: () => proxyModule,
		global: {
			Element,
			HTMLIFrameElement,
			DOMTokenList: FakeTokenList,
		},
	};

	const mod = new TokenListsModule(client);
	mod.apply();

	const iframe = new HTMLIFrameElement();
	iframe.__attrs.set('sandbox', 'allow-scripts');

	const list = iframe.sandbox;
	assert.equal(list.value, 'allow-scripts');

	list.add('allow-same-origin');
	assert.equal(
		iframe.getAttribute('sandbox'),
		'allow-scripts allow-same-origin',
	);
	assert.deepEqual(pageWrites.at(-1), [
		'sandbox',
		'allow-scripts allow-same-origin',
	]);

	list.replace('allow-same-origin', 'allow-forms');
	assert.equal(iframe.getAttribute('sandbox'), 'allow-scripts allow-forms');

	list.remove('allow-forms');
	assert.equal(iframe.getAttribute('sandbox'), 'allow-scripts');

	assert.equal(list.toggle('allow-popups'), true);
	assert.equal(iframe.getAttribute('sandbox'), 'allow-scripts allow-popups');

	// Direct sync() updates detached copy backing list.
	mod.sync(iframe, 'allow-downloads');
	assert.equal(list.value, 'allow-downloads');
	mod.sync(iframe, null);
	assert.equal(list.value, '');
});
