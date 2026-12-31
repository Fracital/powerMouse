import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMarkupSinks() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { markupSinks } from './src/inject/dom/markupSinks.ts';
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
				name: 'markup-sinks-stubs',
				setup(build) {
					const stubs = [
						[/rewriteHTML$/, 'rewriteHTML'],
						[/StompURL$/, 'StompURL'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/Unroute$/, 'Unroute'],
						[/nativeErrors$/, 'nativeErrors'],
						[/rewriter$/, 'rewriter'],
						[/trusted$/, 'trusted'],
						[/cloneNode$/, 'cloneNode'],
						[/modules\/DOMHooks$/, 'DOMHooks'],
						[/stylesheetPIs$/, 'stylesheetPIs'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							rewriteHTML: `export function routeHTML(url) { return 'routed:' + url.href; }`,
							StompURL: `export default class StompURL { constructor(u) { this.href = u.href; } }`,
							Proxy: `export function usePrototype(obj, proto, fn) { return fn(obj); }`,
							Unroute: `export function unrouteCSS(client, s) { return s.replaceAll('css-routed:', ''); }`,
							nativeErrors: `export const withStack = (err) => err;`,
							rewriter: `export function getPublicSuffix(host) { return host === 'github.io' || host === 'com' ? host : host.split('.').at(-1) ?? ''; }`,
							trusted: `export function trustedHTML(s) { return 'T:' + s; }`,
							cloneNode: `
								export default function cloneRawNode(nodes) { return nodes; }
								export function inertDocumentOf(doc) { return doc; }
								export function isHTMLTemplate() { return false; }
								export function isScriptElement(n) { return n && n.isScript === true; }
								export function releaseMarkup() {}
							`,
							DOMHooks: `
								export class CustomElement {}
								export default class DOMHooksModule {}
							`,
							stylesheetPIs: `
								export function stylesheetPIs() {
									return { fold: (xml) => xml.replace('pi-routed', 'pi-orig') };
								}
							`,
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
	return mod.markupSinks;
}

class FakeNode {}
class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

function makeContext(overrides = {}) {
	const events = [];
	const nativeNode = {
		get nodeType() {
			return this._nodeType;
		},
		get ownerDocument() {
			return this._ownerDocument;
		},
	};
	const nativeElement = {
		get shadowRoot() {
			return this._shadowRoot ?? null;
		},
	};
	const client = {
		global: {
			Node: FakeNode,
			DOMException: FakeDOMException,
			document: {
				createElement: (tag) => ({
					tag,
					children: [],
					append(x) {
						this.children.push(x);
					},
				}),
			},
		},
		baseHref: 'https://sub.example.com/page',
		baseURL: new URL('https://sub.example.com/page'),
		url: { url: new URL('https://sub.example.com/page') },
		config: {},
		nestedRoute: false,
		sandboxFlags: null,
		documentDomain: null,
		siteKeyed: true,
		setDocumentDomain(v) {
			events.push(['domain', v]);
		},
		encodingParse: (s, b) => new URL(s, b),
		trustedValue: (v) => (v === null ? null : String(v)),
		styleKind: (el) => el._styleKind ?? null,
		sweepFrames: () => events.push(['sweep']),
		parsedScripts: () => {},
		...overrides,
	};
	const ctx = {
		hooks: {
			inertCopy: (node) => ({ ...node, copied: true }),
			foldMarkup: (html) => html.replaceAll('MARK:', ''),
		},
		markup: {
			client,
			nativeNode,
			nativeElement,
			shadowHost: function () {
				return this._host ?? null;
			},
			rewrite: (html) => `RW(${html})`,
		},
		members: () => ({
			parserOptions: (opts) => ({ options: opts, scripts: false }),
			notes: () => undefined,
			record: () => {},
		}),
		setStyleText: (el, text) => events.push(['styleText', el, text]),
		innerHTMLSet: function (v) {
			events.push(['innerHTML', this, v]);
		},
		replaceChildren: { element: () => {}, fragment: () => {} },
		textContent: { get: () => '', set: () => {} },
		elementSetHTML: () => {},
		elementGetHTML: () => 'MARK:<div>hi</div>',
		domainGet: () => 'sub.example.com',
		getSelection: () => null,
		querySelectorAll: () => [],
		foldMarkers: (n) => events.push(['foldMarkers', n]),
		querySelectorAllOf: () => [],
		inertDocumentFor: () => client.global.document,
	};
	return { ctx, client, events };
}

test('markupSinks.execCommand handles insertHTML, insertImage, and createLink', async () => {
	const markupSinks = await loadMarkupSinks();
	const { ctx, events } = makeContext();
	const sinks = markupSinks(ctx);
	const calls = [];
	const target = function (...args) {
		calls.push(args);
		return true;
	};

	assert.equal(
		sinks.execCommand(
			target,
			{},
			['insertHTML', false, '<b>hi</b>'],
			'inserthtml',
		),
		true,
	);
	assert.equal(calls[0][2], 'T:RW(<b>hi</b>)');

	assert.equal(
		sinks.execCommand(
			target,
			{},
			['insertImage', false, 'https://img.example/a"b.png'],
			'insertimage',
		),
		true,
	);
	assert.equal(calls[1][0], 'insertHTML');
	assert.equal(
		calls[1][2],
		'T:RW(<img src="https://img.example/a&quot;b.png">)',
	);

	assert.equal(
		sinks.execCommand(
			target,
			{},
			['createLink', false, 'https://link.example/x'],
			'createlink',
		),
		true,
	);
	assert.equal(calls[2][2], 'routed:https://link.example/x');
	assert.ok(events.some(([k]) => k === 'sweep'));
});

test('markupSinks.setHTMLUnsafe routes styles, scripts, and normal elements', async () => {
	const markupSinks = await loadMarkupSinks();
	const { ctx, events } = makeContext();
	const sinks = markupSinks(ctx);
	const calls = [];
	const target = function (...args) {
		calls.push(args);
		return 'native';
	};

	// HTML <style> goes through setStyleText
	sinks.setHTMLUnsafe(target, { _nodeType: 1, _styleKind: 'html' }, ['a{}']);
	assert.equal(events[0][0], 'styleText');
	assert.equal(events[0][2], 'a{}');

	// SVG <style> and <script> go through innerHTMLSet
	sinks.setHTMLUnsafe(target, { _nodeType: 1, _styleKind: 'svg' }, ['b{}']);
	sinks.setHTMLUnsafe(target, { _nodeType: 1, isScript: true }, ['x()']);
	assert.equal(events[1][0], 'innerHTML');
	assert.equal(events[2][0], 'innerHTML');

	// Normal element rewrites markup and passes trusted HTML to native target
	assert.equal(
		sinks.setHTMLUnsafe(target, { _nodeType: 1 }, ['<p>ok</p>']),
		'native',
	);
	assert.equal(calls[0][0], 'T:RW(<p>ok</p>)');
});

test('markupSinks.getHTML, serializeToString, and setDomain enforce parity and security rules', async () => {
	const markupSinks = await loadMarkupSinks();
	const { ctx, client, events } = makeContext();
	const sinks = markupSinks(ctx);

	// getHTML folds markers on element copy
	const html = sinks.getHTML(ctx.elementGetHTML, { _nodeType: 1 }, [{}]);
	assert.equal(html, '<div>hi</div>');

	// serializeToString unroutes CSS and folds xml-stylesheet PIs on Document nodes
	const docNode = Object.assign(new FakeNode(), {
		nodeType: 9,
		childNodes: [{ id: 1 }],
	});
	const xml = sinks.serializeToString(
		() => 'MARK:<?xml-stylesheet href="pi-routed"?>css-routed:x',
		{},
		[docNode],
	);
	assert.equal(xml, '<?xml-stylesheet href="pi-orig"?>x');

	// Non-Node passes straight through to native serializer
	assert.equal(
		sinks.serializeToString(() => 'raw', {}, [{}]),
		'raw',
	);

	// setDomain validations
	assert.throws(
		() => sinks.setDomain({}, ['']),
		(e) => e.name === 'SecurityError' && /empty domain/.test(e.message),
	);
	assert.throws(
		() => sinks.setDomain({}, ['other.com']),
		(e) => e.name === 'SecurityError' && /not a suffix/.test(e.message),
	);
	assert.throws(
		() => sinks.setDomain({}, ['com']),
		(e) => e.name === 'SecurityError' && /top-level domain/.test(e.message),
	);
	sinks.setDomain({}, ['example.com']);
	assert.deepEqual(events.at(-1), ['domain', 'example.com']);

	client.sandboxFlags = 'allow-scripts';
	assert.throws(
		() => sinks.setDomain({}, ['example.com']),
		(e) => e.name === 'SecurityError' && /sandboxed/.test(e.message),
	);
});
