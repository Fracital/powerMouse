import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	globalThis.Element ??= class Element {
		getAttributeNames() {
			return [];
		}
		get localName() {
			return '';
		}
		getAttribute() {
			return null;
		}
	};
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { default as CSSReadbackModule } from './src/inject/dom/modules/CSSReadback.ts';
				export { default as ContentSecurityModule } from './src/inject/dom/modules/ContentSecurity.ts';
			`,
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
				name: 'stub-inject-deps',
				setup(build) {
					const stubs = new Map([
						[
							'../../Module',
							`export default class Module { constructor(client) { this.client = client; } }`,
						],
						[
							'../../modules/Proxy',
							`export default class ProxyModule {} export const memberName = (n) => n;`,
						],
						[
							'../../modules/Unroute',
							`export const unrouteCSS = (_c, v) => v.replaceAll('/routed/', '/orig/'); export const unrouteURL = (_c, v) => v.includes('/routed/') ? v.replace('/routed/', '/orig/') : null;`,
						],
						[
							'../../violationViews',
							`export const trustTaggedViolations = () => {};`,
						],
						[
							'../Client',
							`export default class DocumentClient {} export const addDocumentOpenListener = () => {};`,
						],
						['../deferred', `export const deferred = () => () => false;`],
						[
							'../stylesheetPIs',
							`export const isStylesheetPI = () => false; export const stylesheetPIs = () => ({ pageOf: () => '' });`,
						],
						['./DOMAttributes', `export default class DOMAttributesModule {}`],
						['./DOMContentHooks', `export const keptPiece = () => undefined;`],
						['./DOMHooks', `export default class DOMHooksModule {}`],
					]);
					build.onResolve({ filter: /.*/ }, (args) => {
						if (stubs.has(args.path)) {
							return { path: `stub:${args.path}`, namespace: 'stub' };
						}
						return null;
					});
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

test('CSSReadbackModule unroutes CSSRule.cssText, StyleSheet.href, CSSImportRule.href, and Node.textContent inside style elements', async () => {
	const { CSSReadbackModule } = await loadModules();

	class CSSRule {
		get cssText() {
			return 'body { background: url(/routed/bg.png); }';
		}
	}
	class StyleSheet {
		get href() {
			return 'https://proxy.test/routed/app.css';
		}
	}
	class CSSImportRule {
		get href() {
			return 'https://proxy.test/routed/sub.css';
		}
	}
	class Node {
		get parentNode() {
			return this._parent ?? null;
		}
		get textContent() {
			return this._text ?? '';
		}
	}
	class CharacterData extends Node {
		get data() {
			return this._text ?? '';
		}
	}
	class HTMLElement extends Node {
		get innerText() {
			return this._text ?? '';
		}
	}

	const styleEl = new HTMLElement();
	styleEl._isStyle = true;
	styleEl._text = '.a { background: url(/routed/a.png#url); }';
	const textNode = new CharacterData();
	textNode._parent = styleEl;
	textNode._text = '.b { background: url(/routed/b.png#url); }';
	const plainEl = new HTMLElement();
	plainEl._text = '.c { background: url(/routed/c.png#url); }';

	const proxyModule = {
		wrapFunction: (orig, handler) =>
			function (...args) {
				return handler(orig, this, args);
			},
	};
	const client = {
		styleElement: (node) => (node?._isStyle ? node : null),
		getModule: (ctor) => {
			if (ctor.name === 'ProxyModule') return proxyModule;
			return {};
		},
		global: {
			CSSRule,
			StyleSheet,
			CSSImportRule,
			Node,
			CharacterData,
			HTMLElement,
		},
	};

	new CSSReadbackModule(client).apply();

	assert.equal(
		new CSSRule().cssText,
		'body { background: url(/orig/bg.png); }',
	);
	assert.equal(new StyleSheet().href, 'https://proxy.test/orig/app.css');
	assert.equal(new CSSImportRule().href, 'https://proxy.test/orig/sub.css');
	assert.equal(styleEl.textContent, '.a { background: url(/orig/a.png#url); }');
	assert.equal(textNode.data, '.b { background: url(/orig/b.png#url); }');
	assert.equal(
		plainEl.textContent,
		'.c { background: url(/routed/c.png#url); }',
	);
});

test('ContentSecurityModule handles missing SecurityPolicyViolationEvent safely and registers report listener', async () => {
	const { ContentSecurityModule } = await loadModules();
	const handlers = [];
	const reports = [];
	const client = {
		getModule: () => ({ wrapFunction: (orig) => orig }),
		onServiceWorkerMessage: (fn) => handlers.push(fn),
		reportRefusal: (...args) => reports.push(args),
		global: {},
	};

	new ContentSecurityModule(client).apply();
	assert.equal(handlers.length, 0);
	assert.equal(reports.length, 0);
});
