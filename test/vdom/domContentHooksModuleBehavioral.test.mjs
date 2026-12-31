import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDOMContentHooks() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					default as DOMContentHooks,
					htmlName,
					keptPiece,
				} from './src/inject/dom/modules/DOMContentHooks.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		banner: {
			js: `
				class FakeNode {
					get nodeType() { return this._nodeType ?? 1; }
					get nodeName() { return this._nodeName ?? (this._nodeType === 3 ? '#text' : 'DIV'); }
					get parentNode() { return this._parentNode ?? null; }
					get parentElement() { return this._parentElement ?? null; }
					get childNodes() { return this._childNodes ?? []; }
					get firstChild() { return null; }
					get nextSibling() { return null; }
					get isConnected() { return this._isConnected ?? false; }
					get ownerDocument() { return this._ownerDocument ?? null; }
					get nodeValue() { return this._data ?? null; }
					set nodeValue(v) { this._data = v; }
					insertBefore(n) { return n; }
					appendChild(n) { return n; }
					removeChild(n) { return n; }
				}
				class FakeCharacterData extends FakeNode {
					constructor() { super(); this._nodeType = 3; }
					get nodeType() { return 3; }
					get nodeName() { return '#text'; }
					get data() { return this._data ?? ''; }
					set data(v) { this._data = v; }
					appendData(s) { this._data = (this._data ?? '') + s; }
					insertData(off, s) {
						const d = this._data ?? '';
						this._data = d.slice(0, off) + s + d.slice(off);
					}
					replaceData(off, count, s) {
						const d = this._data ?? '';
						this._data = d.slice(0, off) + s + d.slice(off + count);
					}
					deleteData(off, count) {
						const d = this._data ?? '';
						this._data = d.slice(0, off) + d.slice(off + count);
					}
					remove() {}
					replaceWith() {}
				}
				class FakeText extends FakeCharacterData {}
				class FakeDocumentFragment extends FakeNode {
					get nodeType() { return 11; }
					get firstElementChild() { return null; }
					querySelectorAll() { return []; }
				}
				class FakeElement extends FakeNode {
					get namespaceURI() { return this._ns ?? 'http://www.w3.org/1999/xhtml'; }
					get firstElementChild() { return null; }
					querySelectorAll() { return []; }
					getAttribute(k) { return this._attrs?.[k] ?? null; }
					setAttribute(k, v) { (this._attrs ??= {})[k] = v; }
					removeAttribute(k) { if (this._attrs) delete this._attrs[k]; }
					hasAttribute(k) { return !!this._attrs && k in this._attrs; }
					hasAttributeNS() { return false; }
					getAttributeNames() { return Object.keys(this._attrs ?? {}); }
					get shadowRoot() { return null; }
				}
				class FakeHTMLElement extends FakeElement {}
				class FakeHTMLStyleElement extends FakeHTMLElement {
					get sheet() { return this._sheet ?? null; }
				}
				class FakeSVGElement extends FakeElement {}
				class FakeSVGStyleElement extends FakeSVGElement {}
				class FakeHTMLScriptElement extends FakeHTMLElement {}
				class FakeHTMLTemplateElement extends FakeHTMLElement {
					get content() { return new FakeDocumentFragment(); }
				}
				class FakeDocument extends FakeNode {
					get defaultView() { return null; }
					createTextNode(text) {
						const t = new FakeText();
						t._data = text;
						return t;
					}
				}
				globalThis.Node = FakeNode;
				globalThis.CharacterData = FakeCharacterData;
				globalThis.Text = FakeText;
				globalThis.DocumentFragment = FakeDocumentFragment;
				globalThis.Element = FakeElement;
				globalThis.HTMLElement = FakeHTMLElement;
				globalThis.HTMLStyleElement = FakeHTMLStyleElement;
				globalThis.SVGElement = FakeSVGElement;
				globalThis.SVGStyleElement = FakeSVGStyleElement;
				globalThis.HTMLScriptElement = FakeHTMLScriptElement;
				globalThis.HTMLTemplateElement = FakeHTMLTemplateElement;
				globalThis.Document = FakeDocument;
				globalThis.DocumentType = class FakeDocumentType extends FakeNode {};
				globalThis.Range = class FakeRange {
					get startContainer() { return null; }
				};
			`,
		},
		plugins: [
			{
				name: 'content-hooks-stubs',
				setup(build) {
					const stubs = [
						[/cssURL$/, 'cssURL'],
						[/functionSource$/, 'functionSource'],
						[/scriptRoutes$/, 'scriptRoutes'],
						[/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/Unroute$/, 'Unroute'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/rewriter$/, 'rewriter'],
						[/trusted$/, 'trusted'],
						[/Client$/, 'Client'],
						[/cloneNode$/, 'cloneNode'],
						[/namespaces$/, 'namespaces'],
						[/stylesheetPIs$/, 'stylesheetPIs'],
						[/DOMAttributes$/, 'DOMAttributes'],
						[/DOMHooks$/, 'DOMHooks'],
						[/MutationObserver$/, 'MutationObserver'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							cssURL: `export const MAY_ROUTE = /url\\(/i;`,
							functionSource: `export const keptBy = (_s, fn) => fn();`,
							scriptRoutes: `
								export const isSpeculationRules = () => false;
								export const NO_SPECULATION = '';
							`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `
								export default class ProxyModule {}
								export function applyDescriptors(target, source) {
									for (const key of Reflect.ownKeys(source)) {
										const desc = Reflect.getOwnPropertyDescriptor(source, key);
										if (desc) Reflect.defineProperty(target, key, desc);
									}
								}
								export function usePrototype(obj, proto, fn) {
									const prev = Object.getPrototypeOf(obj);
									Object.setPrototypeOf(obj, proto);
									try { return fn(obj); } finally { Object.setPrototypeOf(obj, prev); }
								}
							`,
							Unroute: `export function unrouteCSS(_c, s) { return s.replace(/routed:/g, ''); }`,
							nativeErrors: `export const withStack = (err) => err;`,
							ownCollections: `
								export class LazyWeakMap extends WeakMap {}
								export class LazyWeakSet extends WeakSet {}
							`,
							rewriter: `
								export function modifyCSS(css) { return 'routed:' + css; }
								export function modifyJS(js) { return '/*rw*/' + js; }
							`,
							trusted: `
								export const ownScripts = new WeakSet();
								export function markOwnInjector() {}
								export function trustedScript(s) { return s; }
							`,
							Client: `
								export default class DocumentClient {}
								export function getGlobalParsingState() { return 'parsed'; }
							`,
							cloneNode: `
								export default function cloneRawNode(n) { return n; }
								export const inertClones = new WeakSet();
								export function inertDocumentOf() { return null; }
								export function isHTMLFrame() { return false; }
								export function isHTMLTemplate() { return false; }
								export function isScriptElement() { return false; }
								export function parseHTMLFragmentIn() { return new globalThis.DocumentFragment(); }
								export const startedScripts = new WeakSet();
							`,
							namespaces: `export const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';`,
							stylesheetPIs: `
								export function isStylesheetPI() { return false; }
								export function landStylesheetPIs() {}
								export function stylesheetPIs() { return { edited: (_t, fn) => fn(_t), settle() {} }; }
							`,
							DOMAttributes: `
								export default class DOMAttributesModule {}
								export function scriptType() { return 'generic'; }
								export function shouldRewriteScript() { return true; }
							`,
							DOMHooks: `
								export default class DOMHooksModule {}
								export const CustomElement = Symbol('ce');
								export const nativeElement = Object.create(globalThis.Element.prototype);
								export const nativeHTMLElement = Object.create(globalThis.HTMLElement.prototype);
								export const nativeNode = Object.create(globalThis.Node.prototype);
								export const nativeGetter = (proto, key) => {
									let p = proto;
									while (p) {
										const d = Reflect.getOwnPropertyDescriptor(p, key);
										if (d?.get) return d.get;
										p = Reflect.getPrototypeOf(p);
									}
									return () => undefined;
								};
								export const pendingAttributes = new WeakMap();
							`,
							MutationObserver: `
								export function hiddenMove(_t, _n, fn) { return fn(); }
								export function hiddenMutation(fn) { return fn(); }
								export function markerPrefix() { return 's_o:'; }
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

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

test('DOMContentHooks exports htmlName/keptPiece and routes style CharacterData edits while holding @import', async () => {
	const { DOMContentHooks, htmlName, keptPiece } = await loadDOMContentHooks();

	// htmlName uppercases HTML elements, keeps SVG case and non-element nodeName
	const htmlDiv = new globalThis.Element();
	htmlDiv._nodeName = 'div';
	htmlDiv._ns = 'http://www.w3.org/1999/xhtml';
	assert.equal(htmlName(htmlDiv), 'DIV');

	const svgPath = new globalThis.Element();
	svgPath._nodeName = 'path';
	svgPath._ns = 'http://www.w3.org/2000/svg';
	assert.equal(htmlName(svgPath), 'path');

	const textNode = new globalThis.Text();
	assert.equal(htmlName(textNode), '#text');

	const styleEl = new globalThis.HTMLStyleElement();
	styleEl._nodeName = 'STYLE';
	const styleText = new globalThis.Text();
	styleText._parentElement = styleEl;
	styleEl._childNodes = [styleText];
	const textStyles = new WeakMap([[styleText, styleEl]]);

	const client = {
		global: globalThis,
		config: {},
		baseURL: new URL('https://a.example/page'),
		rewrittenScripts: new WeakMap(),
		styleKind: (n) => (n === styleEl ? 'html' : null),
		styleOfText: (n) => textStyles.get(n) ?? null,
		prepareStyleText: (css) => 'routed:' + css,
		refuseInlineStyle: () => false,
		giveCodeNonce() {},
		prewrittenStyleSource: () => undefined,
		scriptPrepared: (_s, src) => src,
		prewrittenScript: () => undefined,
		moduleText: (s) => s,
		refuseInlineScript: () => false,
		routeImportMap: (s) => s,
		copyingMarkup: false,
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			if (Mod.name === 'DOMAttributesModule')
				return { uncontrolled: () => false };
			if (Mod.name === 'DOMHooksModule')
				return {
					requireElement: (n) => n,
					hooksAttribute: () => false,
				};
			return null;
		},
	};

	new DOMContentHooks(client).apply();

	// Setting CharacterData.data on a style text node routes CSS before landing
	styleText.data = 'body { color: red; }';
	assert.equal(styleText._data, 'routed:body { color: red; }');

	// Setting an @import piece holds and settles it, keeping the page text in keptPiece()
	styleText.data = "@import url('https://cdn.example/a.css');";
	assert.equal(
		styleText._data,
		"routed:@import url('https://cdn.example/a.css');",
	);
	assert.equal(
		keptPiece(styleText, styleText._data),
		"@import url('https://cdn.example/a.css');",
	);
	assert.equal(keptPiece(styleText, 'other'), undefined);

	// appendData edits against the page's text, then settles again
	styleText.appendData(' /*tail*/');
	assert.equal(
		styleText._data,
		"routed:@import url('https://cdn.example/a.css'); /*tail*/",
	);
	assert.equal(
		keptPiece(styleText, styleText._data),
		"@import url('https://cdn.example/a.css'); /*tail*/",
	);
});
