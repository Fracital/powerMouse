import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCssReadbackModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as CSSReadbackModule } from './src/inject/dom/modules/CSSReadback.ts';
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
				name: 'css-readback-stubs',
				setup(build) {
					const stubs = [
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/Unroute$/, 'Unroute'],
						[/Client$/, 'Client'],
						[/cssRules$/, 'cssRules'],
						[/stylesheetPIs$/, 'stylesheetPIs'],
						[/DOMAttributes$/, 'DOMAttributes'],
						[/DOMContentHooks$/, 'DOMContentHooks'],
						[/DOMHooks$/, 'DOMHooks'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `
								export function unrouteCSS(_c, v, quoted) {
									return v.replaceAll('#url(routed)', quoted ? 'url("orig")' : 'url(orig)');
								}
								export function unrouteURL(_c, v) {
									return v.startsWith('https://proxy.example/r/') ? v.slice('https://proxy.example/r/'.length) : v;
								}
							`,
							Client: `export default class DocumentClient {}`,
							cssRules: `export const RULE_STYLE_INTERFACES = ['CSSStyleRule'];`,
							stylesheetPIs: `
								export function isStylesheetPI(n) { return Boolean(n && n._isPI); }
								export function stylesheetPIs() { return { pageOf: () => 'href="orig.css"' }; }
							`,
							DOMAttributes: `export default class DOMAttributesModule {}`,
							DOMContentHooks: `
								export function keptPiece(n) { return n && n._kept ? n._kept : undefined; }
							`,
							DOMHooks: `export default class DOMHooksModule {}`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
	return mod.CSSReadbackModule;
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

test('CSSReadbackModule unroutes cssText, href, rule.style, style text, PIs, and serialized markup', async () => {
	const CSSReadbackModule = await loadCssReadbackModule();

	class FakeCSSRule {
		constructor(cssText) {
			this._cssText = cssText;
		}
		get cssText() {
			return this._cssText;
		}
	}
	class FakeStyleSheet {
		constructor(href) {
			this._href = href;
		}
		get href() {
			return this._href;
		}
	}
	class FakeCSSImportRule {
		constructor(href) {
			this._href = href;
		}
		get href() {
			return this._href;
		}
	}
	class FakeCSSStyleRule {
		constructor(style) {
			this._style = style;
		}
		get style() {
			return this._style;
		}
	}
	class FakeNode {
		constructor(parent, text) {
			this._parentNode = parent;
			this._text = text;
		}
		get parentNode() {
			return this._parentNode;
		}
		get textContent() {
			return this._text;
		}
		get nodeValue() {
			return this._text;
		}
	}
	class FakeCharacterData extends FakeNode {
		get data() {
			return this._text;
		}
	}
	class FakeHTMLElement extends FakeNode {
		get innerText() {
			return this._text;
		}
	}

	const domAttributes = {
		wrapDeclaration: (decl) => ({ wrapped: true, decl }),
	};
	const domHooks = {
		serializeOriginal: (el) => el._ser,
		foldMarkup: (html) => `FOLD(${html})`,
	};
	const global = {
		CSSRule: FakeCSSRule,
		StyleSheet: FakeStyleSheet,
		CSSImportRule: FakeCSSImportRule,
		CSSStyleRule: FakeCSSStyleRule,
		Node: FakeNode,
		CharacterData: FakeCharacterData,
		HTMLElement: FakeHTMLElement,
	};
	const client = {
		global,
		deobfuscateCSS: (s) => s.replaceAll('OBF', 'PLAIN'),
		styleElement: (n) => Boolean(n && n._isStyle),
		getModule: (cls) =>
			cls.name === 'ProxyModule'
				? proxyModule
				: cls.name === 'DOMAttributesModule'
					? domAttributes
					: cls.name === 'DOMHooksModule'
						? domHooks
						: undefined,
	};

	new CSSReadbackModule(client).apply();

	// cssText unroutes with quoted URLs and deobfuscates
	assert.equal(
		new FakeCSSRule('OBF #url(routed)').cssText,
		'PLAIN url("orig")',
	);
	assert.equal(
		new FakeStyleSheet('https://proxy.example/r/https://a.example/s.css').href,
		'https://a.example/s.css',
	);
	assert.equal(
		new FakeCSSImportRule('https://proxy.example/r/https://a.example/i.css')
			.href,
		'https://a.example/i.css',
	);

	// Rule style getter wraps declaration via DOMAttributesModule
	const rawDecl = { color: 'red' };
	assert.deepEqual(new FakeCSSStyleRule(rawDecl).style, {
		wrapped: true,
		decl: rawDecl,
	});

	// Style element textContent & child text node data unroute CSS
	const styleEl = new FakeHTMLElement(null, 'a{bg:#url(routed)}');
	styleEl._isStyle = true;
	assert.equal(styleEl.textContent, 'a{bg:url(orig)}');
	assert.equal(styleEl.innerText, 'a{bg:url(orig)}');
	const childText = new FakeCharacterData(styleEl, 'b{bg:#url(routed)}');
	assert.equal(childText.data, 'b{bg:url(orig)}');

	// Stylesheet PI returns pageOf(); keptPiece overrides raw text
	const pi = new FakeCharacterData(null, 'href="routed"');
	pi._isPI = true;
	assert.equal(pi.data, 'href="orig.css"');
	const kept = new FakeNode(null, 'raw');
	kept._kept = 'original-kept';
	assert.equal(kept.textContent, 'original-kept');

	// Non-style text stays untouched
	const plain = new FakeHTMLElement(null, '#url(routed)');
	client.deobfuscateCSS = undefined;
	assert.equal(plain.textContent, '#url(routed)');
	assert.equal(plain.innerText, '#url(routed)');

	// DOMHooks serializeOriginal and foldMarkup run through css()
	assert.equal(
		domHooks.serializeOriginal({ _ser: '#url(routed)' }, true),
		'url(orig)',
	);
	assert.equal(domHooks.foldMarkup('#url(routed)'), 'FOLD(url(orig))');
});
