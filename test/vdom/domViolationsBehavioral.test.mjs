import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadViolations() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					noteBaseSite,
					noteFormSite,
					markupBaseSite,
					dispatchViolation,
					refusedTrustedPolicy,
					trustedTypeError,
					evalError,
					violationShows,
					violationURL,
					violationSample,
					violationPageCode,
				} from './src/inject/dom/violations.ts';
				export { parsedBases } from './src/inject/dom/cloneNode';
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
				name: 'violations-stubs',
				setup(build) {
					build.onResolve({ filter: /csp$/ }, () => ({
						path: 'csp',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
						path: 'Proxy',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /modules\/Unroute$/ }, () => ({
						path: 'Unroute',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /ownCollections$/ }, () => ({
						path: 'ownCollections',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /violationDispatch$/ }, () => ({
						path: 'violationDispatch',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /cloneNode$/ }, () => ({
						path: 'cloneNode',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /deferred$/ }, () => ({
						path: 'deferred',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'csp') {
							return {
								loader: 'js',
								contents: `
									export function governing(policy, directive) {
										const list = policy.directives.get(directive);
										return list ? { directive, sources: list } : null;
									}
								`,
							};
						}
						if (args.path === 'Proxy') {
							return {
								loader: 'js',
								contents: `export default class ProxyModule {}`,
							};
						}
						if (args.path === 'Unroute') {
							return {
								loader: 'js',
								contents: `
									export default class UnrouteModule {}
									export function unrouteURL(client, url) {
										if (typeof url === 'string' && url.startsWith('https://proxy.example/r/')) {
											return url.slice('https://proxy.example/r/'.length);
										}
										return url;
									}
								`,
							};
						}
						if (args.path === 'ownCollections') {
							return {
								loader: 'js',
								contents: `
									export class LazyMap extends Map {}
									export class LazyWeakMap extends WeakMap {}
									export class LazyWeakSet extends WeakSet {}
								`,
							};
						}
						if (args.path === 'violationDispatch') {
							return {
								loader: 'js',
								contents: `
									export const dispatched = [];
									export function dispatchAsTrusted(g, pm, views, disp, doc, targets, ev) {
										dispatched.push({ doc, targets, ev });
										disp.call(doc, ev);
									}
								`,
							};
						}
						if (args.path === 'cloneNode') {
							return {
								loader: 'js',
								contents: `export const parsedBases = new WeakMap();`,
							};
						}
						if (args.path === 'deferred') {
							return {
								loader: 'js',
								contents: `
									export const defState = { reports: [], match: false };
									export function deferred(name) {
										if (name === 'deliverReport') {
											return (client, policy, body) => defState.reports.push(body);
										}
										if (name === 'sourcesMatch') {
											return () => defState.match;
										}
										if (name === 'onOwnSlot') {
											return (client, value) => ({ value, slot: false });
										}
										throw new Error('unexpected deferred: ' + name);
									}
								`,
							};
						}
						return { loader: 'js', contents: '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

class FakeViolationEvent {
	constructor(type, init = {}) {
		this.type = type;
		this.blockedURI = init.blockedURI ?? '';
		this.documentURI = init.documentURI ?? '';
		this.referrer = init.referrer ?? '';
		this.violatedDirective = init.violatedDirective ?? '';
		this.effectiveDirective = init.effectiveDirective ?? '';
		this.originalPolicy = init.originalPolicy ?? '';
		this.disposition = init.disposition ?? 'enforce';
		this.statusCode = init.statusCode ?? 200;
		this.sample = init.sample ?? '';
		this._sourceFile = init.sourceFile ?? '';
		this._lineNumber = init.lineNumber ?? 0;
		this._columnNumber = init.columnNumber ?? 0;
	}
	get sourceFile() {
		return this._sourceFile;
	}
	get lineNumber() {
		return this._lineNumber;
	}
	get columnNumber() {
		return this._columnNumber;
	}
}

function makeClient() {
	const events = [];
	const doc = {
		dispatchEvent(ev) {
			events.push(ev);
		},
	};
	const global = {
		EvalError,
		TypeError,
		WebAssembly,
		SecurityPolicyViolationEvent: FakeViolationEvent,
		EventTarget: {
			prototype: {
				dispatchEvent(ev) {
					events.push(ev);
				},
			},
		},
		document: doc,
	};
	const proxyModule = {
		wrapFunction: (native, wrap) =>
			function (...args) {
				return wrap(native, this, args);
			},
	};
	const unrouteModule = {
		callerSite: () => ({
			filename: 'https://a.example/app.js?v=1#top',
			lineno: 12,
			colno: 34,
		}),
	};
	return {
		events,
		doc,
		client: {
			global,
			sites: null,
			url: { url: new URL('https://a.example/page?q=1#frag') },
			violationViews: new WeakMap(),
			codeViolationTarget: new WeakMap(),
			referrerOf: () => 'https://ref.example/',
			refusedURI: (v) =>
				v === 'refused://base'
					? { url: 'https://evil.example/', blocked: 'https://evil.example/' }
					: null,
			pagePolicies: () => [],
			pageRefusals: () => [],
			codeSample: (v) => `page:${v}`,
			getModule: (cls) =>
				cls.name === 'ProxyModule' ? proxyModule : unrouteModule,
		},
	};
}

test('refusedTrustedPolicy, trustedTypeError, and evalError match Chrome rules', async () => {
	const { refusedTrustedPolicy, trustedTypeError, evalError } =
		await loadViolations();

	const pAllow = {
		text: 'trusted-types foo',
		disposition: 'enforce',
		directives: new Map([['trusted-types', ['foo']]]),
	};
	const pDup = {
		text: "trusted-types foo 'allow-duplicates'",
		disposition: 'enforce',
		directives: new Map([['trusted-types', ['foo', "'allow-duplicates'"]]]),
	};
	const pNone = {
		text: "trusted-types 'none'",
		disposition: 'enforce',
		directives: new Map([['trusted-types', ["'none'"]]]),
	};

	assert.deepEqual(refusedTrustedPolicy([pAllow], 'foo', new Set()), []);
	assert.equal(refusedTrustedPolicy([pAllow], 'bar', new Set()).length, 1);
	assert.match(
		refusedTrustedPolicy([pAllow], 'bar', new Set())[0].message,
		/Policy "bar" disallowed/,
	);
	assert.match(
		refusedTrustedPolicy([pAllow], 'foo', new Set(['foo']))[0].message,
		/already exists/,
	);
	assert.deepEqual(refusedTrustedPolicy([pDup], 'foo', new Set(['foo'])), []);
	assert.equal(refusedTrustedPolicy([pNone], 'foo', new Set()).length, 1);

	const ttSet = trustedTypeError(
		globalThis,
		'Element innerHTML',
		'TrustedHTML',
		'.',
		false,
	);
	assert.ok(ttSet instanceof TypeError);
	assert.match(
		ttSet.message,
		/set the 'innerHTML' property on 'Element'.*TrustedHTML/,
	);

	const ttMethod = trustedTypeError(
		globalThis,
		'Document write',
		'TrustedHTML',
		'.',
		false,
	);
	assert.match(ttMethod.message, /execute 'write' on 'Document'/);

	const ttCtor = trustedTypeError(
		globalThis,
		'Worker constructor',
		'TrustedScriptURL',
		'.',
		false,
	);
	assert.match(ttCtor.message, /construct 'Worker'/);

	const evErr = evalError(globalThis, 'eval', "script-src 'self'");
	assert.ok(evErr instanceof EvalError);
	assert.match(evErr.message, /unsafe-eval/);

	const wasmErr = evalError(globalThis, 'wasm-compile', "script-src 'self'");
	assert.ok(wasmErr instanceof WebAssembly.CompileError);
	assert.match(wasmErr.message, /WebAssembly\.compile\(\)/);
});

test('markupBaseSite, noteBaseSite, and dispatchViolation place line/col and target', async () => {
	const {
		markupBaseSite,
		noteBaseSite,
		noteFormSite,
		dispatchViolation,
		parsedBases,
	} = await loadViolations();
	const { client, doc, events } = makeClient();

	const parsed = {};
	const el = {};
	parsedBases.set(el, parsed);
	const markup =
		'<!-- <base href="ignored"> -->\n<script><base href="x"></script>\n<base href="https://evil.example/">';
	markupBaseSite(client, markup, parsed);
	noteBaseSite(client, el, 'https://evil.example/#h');

	const policy = {
		text: "base-uri 'self'",
		disposition: 'enforce',
		directives: new Map([['base-uri', ["'self'"]]]),
	};
	dispatchViolation(
		client,
		FakeViolationEvent,
		doc,
		policy,
		'base-uri',
		'https://evil.example/',
		'',
		el,
	);
	assert.equal(events.length, 1);
	assert.equal(events[0].sourceFile, 'https://a.example/page');
	assert.equal(events[0].lineNumber, 3);
	assert.equal(events[0].documentURI, 'https://a.example/page?q=1');
	assert.equal(events[0].referrer, 'https://ref.example/');
	assert.equal(client.codeViolationTarget.get(events[0]), el);

	// Form submission with _blank records empty site
	noteFormSite(client, 'https://submit.example/go', '_blank');
	dispatchViolation(
		client,
		FakeViolationEvent,
		doc,
		policy,
		'form-action',
		'https://submit.example/go',
		'',
		doc,
	);
	assert.equal(events[1].sourceFile, '');
	assert.equal(events[1].lineNumber, 0);
});

test('violationURL, violationSample, violationPageCode, and violationShows', async () => {
	const { violationURL, violationSample, violationPageCode, violationShows } =
		await loadViolations();
	const { client } = makeClient();
	assert.equal(
		violationURL(
			client,
			'https://proxy.example/r/https://b.example/',
			'referrer',
		),
		'https://ref.example/',
	);
	assert.equal(
		violationURL(client, 'refused://base', 'blockedURI'),
		'https://evil.example/',
	);
	assert.equal(
		violationURL(
			client,
			'https://proxy.example/r/https://b.example/x#hash',
			'blockedURI',
		),
		'https://b.example/x',
	);

	const scriptEl = {
		localName: 'script',
		textContent: 'x'.repeat(60),
	};
	const attrEl = {
		localName: 'div',
		attrs: { onclick: 'rewritten_call()' },
		pageAttrs: { onclick: 'page_call()' },
		getAttribute(n) {
			return this.pageAttrs[n] ?? null;
		},
	};
	const natives = {
		policy: function () {
			return this.originalPolicy;
		},
		blocked: function () {
			return this.blockedURI;
		},
		directive: function () {
			return this.effectiveDirective;
		},
		source: function () {
			return this.sourceFile;
		},
		localName: function () {
			return this.localName;
		},
		attributeNames: function () {
			return Object.keys(this.attrs ?? {});
		},
		getAttribute: function (n) {
			return this.attrs?.[n] ?? null;
		},
	};

	assert.equal(violationPageCode(natives, scriptEl, 'rewritten').length, 40);
	assert.equal(violationPageCode(natives, attrEl, 'rewritten_'), 'page_call()');
	assert.equal(
		violationSample(
			client,
			natives,
			() => null,
			{ blockedURI: 'eval' },
			'snippet',
		),
		'page:snippet',
	);
	assert.equal(
		violationSample(
			client,
			natives,
			() => attrEl,
			{ blockedURI: 'inline' },
			'rewritten_',
		),
		'page_call()',
	);

	// Temporary unrouted base-uri violation with raw http URL is hidden
	client.pagePolicies = () => [
		{
			policy: {
				text: "base-uri 'self'",
				disposition: 'enforce',
				directives: new Map([['base-uri', ["'self'"]]]),
			},
			browser: 'browser-policy',
			self: new URL('https://a.example/page'),
		},
	];
	assert.equal(
		violationShows(client, natives, {
			originalPolicy: 'browser-policy',
			blockedURI: 'https://other.example/',
			effectiveDirective: 'base-uri',
			sourceFile: '',
		}),
		false,
	);
});
