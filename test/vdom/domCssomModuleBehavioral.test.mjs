import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCssomModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as CSSOMModule } from './src/inject/dom/modules/CSSOM.ts';
				export { opaqueCopies, blobLoads } from './src/inject/dom/blobLoads';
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
				name: 'cssom-stubs',
				setup(build) {
					const stubs = [
						[/cssURL$/, 'cssURL'],
						[/cssURLs$/, 'cssURLs'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/ResourceTiming$/, 'ResourceTiming'],
						[/modules\/Unroute$/, 'Unroute'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/rewriter$/, 'rewriter'],
						[/blobLoads$/, 'blobLoads'],
						[/Client$/, 'Client'],
						[/cssRules$/, 'cssRules'],
						[/DOMAttributes$/, 'DOMAttributes'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							cssURL: `export const MAY_ROUTE = /url\\s*\\(/i;`,
							cssURLs: `export function rewriteCSSValueURLs(s) { return s.replace(/url\\(([^)]+)\\)/gi, 'url(FALLBACK:$1)'); }`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							ResourceTiming: `export default class ResourceTimingModule {}`,
							Unroute: `
								export function unrouteURL(_c, u) {
									return u.startsWith('https://proxy.example/r/') ? u.slice('https://proxy.example/r/'.length) : u;
								}
							`,
							nativeErrors: `export const withStack = (err) => err;`,
							ownCollections: `
								export class LazyWeakMap extends WeakMap {}
								export class LazyWeakSet extends WeakSet {}
							`,
							rewriter: `
								export function modifyCSS(css, _base, mode) {
									if (css.includes('BAD_CSS')) throw new Error('parse error');
									return css.replace(/url\\(([^)]+)\\)/gi, (_, p) => 'url(RW:' + (mode || 'sheet') + ':' + p + ')');
								}
							`,
							blobLoads: `
								export const blobLoads = new Map();
								export const opaqueCopies = new Set();
							`,
							Client: `export default class DocumentClient {}`,
							cssRules: `export const RULE_METHOD_INTERFACES = ['CSSGroupingRule'];`,
							DOMAttributes: `export default class DOMAttributesModule {}`,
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
	wrapFunction(native, wrap, isCtor) {
		if (isCtor) {
			return new Proxy(native, {
				apply: (t, that, args) => wrap(t, that, args, undefined),
				construct: (t, args, newTarget) => wrap(t, undefined, args, newTarget),
			});
		}
		return function (...args) {
			return wrap(native, this, args);
		};
	},
};

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

test('CSSOMModule rewrites sheet/rule/FontFace CSS and blocks foreign stylesheet rule access', async () => {
	const { CSSOMModule, opaqueCopies } = await loadCssomModule();
	opaqueCopies.clear();

	class FakeLink {
		constructor(crossOrigin) {
			this._crossOrigin = crossOrigin;
		}
		get crossOrigin() {
			return this._crossOrigin;
		}
	}
	class FakeStyleSheet {
		constructor(href = '', ownerNode = null) {
			this._href = href;
			this._ownerNode = ownerNode;
		}
		get href() {
			return this._href;
		}
		get ownerNode() {
			return this._ownerNode;
		}
	}
	const inserted = [];
	class FakeCSSStyleSheet extends FakeStyleSheet {
		get cssRules() {
			return inserted;
		}
		get rules() {
			return inserted;
		}
		insertRule(rule) {
			inserted.push(rule);
			return inserted.length - 1;
		}
		replaceSync(css) {
			inserted.push(['replaceSync', css]);
		}
		async replace(css) {
			inserted.push(['replace', css]);
			return this;
		}
		deleteRule(i) {
			inserted.splice(i, 1);
		}
		addRule(sel, body) {
			inserted.push(['addRule', sel, body]);
			return 0;
		}
		removeRule(i) {
			inserted.splice(i, 1);
		}
	}
	class FakeCSSGroupingRule {
		insertRule(rule) {
			inserted.push(['group', rule]);
			return 0;
		}
	}
	class FakeFontFace {
		constructor(family, source) {
			this.family = family;
			this.source = source;
		}
		async load() {
			return this;
		}
		get loaded() {
			return Promise.resolve(this);
		}
	}

	const global = {
		DOMException: FakeDOMException,
		Promise,
		StyleSheet: FakeStyleSheet,
		CSSStyleSheet: FakeCSSStyleSheet,
		CSSGroupingRule: FakeCSSGroupingRule,
		HTMLLinkElement: FakeLink,
		FontFace: FakeFontFace,
	};
	const client = {
		global,
		baseURL: new URL('https://a.example/page'),
		url: { url: new URL('https://a.example/page') },
		opaqueRequests: false,
		obfuscateCSS: (s) => `OBF(${s})`,
		obfuscateSelector: (s) => `SEL(${s})`,
		controlledClient: () => client,
		getModule: (cls) => (cls.name === 'ProxyModule' ? proxyModule : undefined),
	};

	new CSSOMModule(client).apply();

	// Same-origin sheet rewrites rules and falls back on parse error
	const ownSheet = new FakeCSSStyleSheet(
		'https://proxy.example/r/https://a.example/a.css',
	);
	ownSheet.insertRule('div{background:url(bg.png)}');
	assert.equal(inserted[0], 'OBF(div{background:url(RW:sheet:bg.png)})');
	ownSheet.insertRule('BAD_CSS url(x.png)');
	assert.equal(inserted[1], 'OBF(BAD_CSS url(FALLBACK:x.png))');
	ownSheet.addRule('.x', 'background:url(y.png)');
	assert.deepEqual(inserted[2], [
		'addRule',
		'SEL(.x)',
		'background:url(RW:declarationList:y.png)',
	]);

	// Nested grouping rule rewrites CSS
	new FakeCSSGroupingRule().insertRule('a{background:url(z.png)}');
	assert.deepEqual(inserted[3], [
		'group',
		'OBF(a{background:url(RW:sheet:z.png)})',
	]);

	// Cross-origin sheet without CORS throws SecurityError
	const foreign = new FakeCSSStyleSheet(
		'https://proxy.example/r/https://b.example/b.css',
		new FakeLink(null),
	);
	assert.throws(
		() => foreign.cssRules,
		(e) => e instanceof FakeDOMException && e.name === 'SecurityError',
	);
	assert.throws(
		() => foreign.insertRule('a{}'),
		(e) => e instanceof FakeDOMException && e.name === 'SecurityError',
	);

	// Cross-origin sheet with CORS allows access
	const cors = new FakeCSSStyleSheet(
		'https://proxy.example/r/https://b.example/c.css',
		new FakeLink('anonymous'),
	);
	assert.ok(Array.isArray(cors.cssRules));

	// Opaque blob copy throws SecurityError
	opaqueCopies.add('blob:proxy/opaque');
	const opaque = new FakeCSSStyleSheet('blob:proxy/opaque');
	assert.throws(
		() => opaque.rules,
		(e) => e instanceof FakeDOMException && e.name === 'SecurityError',
	);

	// FontFace rewrites string src, passes ArrayBuffer, rejects call without new
	assert.throws(() => global.FontFace('F', 'url(f.woff2)'), TypeError);
	const f = new global.FontFace('F', 'url(f.woff2)');
	assert.equal(f.source, 'url(RW:declarationList:f.woff2)');
	const buf = new ArrayBuffer(4);
	assert.equal(new global.FontFace('F', buf).source, buf);
});
