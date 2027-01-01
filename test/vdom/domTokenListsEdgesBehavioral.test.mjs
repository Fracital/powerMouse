import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTokenLists() {
	const out = await esbuild.build({
		banner: {
			js: `
				class FakeTokenList {
					constructor(el, attr) {
						this._el = el;
						this._attr = attr;
					}
					_tokens() {
						const v = this._el._attrs.get(this._attr);
						return v ? v.trim().split(/\\s+/).filter(Boolean) : [];
					}
					get value() {
						return this._el._attrs.get(this._attr) ?? '';
					}
					set value(v) {
						this._el._attrs.set(this._attr, String(v));
					}
					add(...items) {
						const set = new Set(this._tokens());
						for (const item of items) set.add(String(item));
						this._el._attrs.set(this._attr, [...set].join(' '));
					}
					remove(...items) {
						const set = new Set(this._tokens());
						for (const item of items) set.delete(String(item));
						this._el._attrs.set(this._attr, [...set].join(' '));
					}
					toggle(item, force) {
						const set = new Set(this._tokens());
						const s = String(item);
						const has = set.has(s);
						const want = force === undefined ? !has : Boolean(force);
						if (want) set.add(s);
						else set.delete(s);
						if (want !== has) this._el._attrs.set(this._attr, [...set].join(' '));
						return want;
					}
					replace(oldTok, newTok) {
						const list = this._tokens();
						const idx = list.indexOf(String(oldTok));
						if (idx === -1) return false;
						list[idx] = String(newTok);
						this._el._attrs.set(this._attr, list.join(' '));
						return true;
					}
				}
				class FakeNode {
					constructor(doc) {
						this._doc = doc;
					}
					get ownerDocument() {
						return this._doc;
					}
				}
				class FakeElement extends FakeNode {
					constructor(doc, localName) {
						super(doc);
						this._localName = localName;
						this._attrs = new Map();
					}
					get localName() {
						return this._localName;
					}
					getAttribute(name) {
						return this._attrs.get(String(name)) ?? null;
					}
					setAttribute(name, value) {
						this._attrs.set(String(name), String(value));
					}
					removeAttribute(name) {
						this._attrs.delete(String(name));
					}
				}
				class FakeHTMLIFrameElement extends FakeElement {
					get sandbox() {
						return (this._sandbox ??= new FakeTokenList(this, 'sandbox'));
					}
				}
				class FakeDocument {
					createElement(tag) {
						return tag === 'iframe'
							? new FakeHTMLIFrameElement(this, tag)
							: new FakeElement(this, tag);
					}
				}
				globalThis.Node = FakeNode;
				globalThis.Element = FakeElement;
				globalThis.HTMLIFrameElement = FakeHTMLIFrameElement;
				globalThis.Document = FakeDocument;
				globalThis.DOMTokenList = FakeTokenList;
			`,
		},
		stdin: {
			contents: `
				export { default as TokenListsModule } from './src/inject/dom/modules/TokenLists';
				export const env = {
					FakeDocument: globalThis.Document,
					FakeElement: globalThis.Element,
					FakeHTMLIFrameElement: globalThis.HTMLIFrameElement,
					FakeTokenList: globalThis.DOMTokenList,
				};
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
		plugins: [
			{
				name: 'rewriter-lib-stub',
				setup(build) {
					build.onResolve(
						{ filter: /^stomp:(?:rewriter-lib|deferred-shared)$/ },
						(args) => ({
							path: args.path,
							namespace: 'stub',
						}),
					);
					build.onResolve({ filter: /DOMHooks$/ }, () => ({
						path: 'DOMHooks',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents:
							args.path === 'DOMHooks'
								? `export const nativeElement = {
									getAttribute(n) { return this._attrs.get(String(n)) ?? null; },
									setAttribute(n, v) { this._attrs.set(String(n), String(v)); },
									removeAttribute(n) { this._attrs.delete(String(n)); },
								};`
								: args.path === 'stomp:deferred-shared'
									? 'export const shared = {}; export default {};'
									: 'export default "";',
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('TokenListsModule proxies iframe.sandbox through detached copy and skips no-op writes', async () => {
	const { TokenListsModule, env } = await loadTokenLists();
	const { FakeDocument, FakeElement, FakeHTMLIFrameElement, FakeTokenList } =
		env;

	const proxyModule = {
		wrapFunction(fn, handler) {
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};

	const writes = [];
	const pageValues = new WeakMap();
	const origGet = FakeElement.prototype.getAttribute;
	const origSet = FakeElement.prototype.setAttribute;
	FakeElement.prototype.getAttribute = function (name) {
		if (name === 'sandbox' && pageValues.has(this)) {
			return pageValues.get(this);
		}
		return origGet.call(this, name);
	};
	FakeElement.prototype.setAttribute = function (name, value) {
		if (name === 'sandbox') {
			writes.push(String(value));
			pageValues.set(this, String(value));
			return;
		}
		return origSet.call(this, name, value);
	};

	const mod = new TokenListsModule({
		global: globalThis,
		getModule: () => proxyModule,
	});
	mod.apply();

	const doc = new FakeDocument();
	const iframe = doc.createElement('iframe');
	pageValues.set(iframe, 'allow-scripts');

	const list1 = iframe.sandbox;
	const list2 = iframe.sandbox;
	assert.equal(list1, list2);
	assert.equal(list1.value, 'allow-scripts');

	list1.add('allow-forms');
	assert.deepEqual(writes, ['allow-scripts allow-forms']);

	// toggle forcing an already-present token does not trigger setAttribute.
	assert.equal(list1.toggle('allow-scripts', true), true);
	assert.equal(writes.length, 1);

	// replace missing token returns false and does not trigger setAttribute.
	assert.equal(list1.replace('missing', 'allow-popups'), false);
	assert.equal(writes.length, 1);

	// replace present token updates attribute.
	assert.equal(list1.replace('allow-forms', 'allow-popups'), true);
	assert.equal(writes.at(-1), 'allow-scripts allow-popups');

	// remove updates attribute.
	list1.remove('allow-scripts');
	assert.equal(writes.at(-1), 'allow-popups');

	// Direct value assignment updates attribute.
	list1.value = 'allow-same-origin';
	assert.equal(writes.at(-1), 'allow-same-origin');

	// Sync updates cached detached list view.
	mod.sync(iframe, 'allow-downloads');
	assert.equal(list1.value, 'allow-downloads');

	// Unowned DOMTokenList delegates directly.
	const other = new FakeElement(doc, 'div');
	const otherList = new FakeTokenList(other, 'class');
	otherList.add('foo');
	assert.equal(other.getAttribute('class'), 'foo');
	assert.ok(iframe instanceof FakeHTMLIFrameElement);
});
