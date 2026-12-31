import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPolicyChecks() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { policyChecks } from './src/inject/dom/policyChecks.ts';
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
				name: 'policy-checks-stubs',
				setup(build) {
					const stubMap = [
						[/csp$/, 'csp'],
						[/cspJudge$/, 'cspJudge'],
						[/cspSources$/, 'cspSources'],
						[/functionSource$/, 'functionSource'],
						[/rewriteHTML$/, 'rewriteHTML'],
						[/routeURL$/, 'routeURL'],
						[/sha$/, 'sha'],
						[/StompURL$/, 'StompURL'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/Unroute$/, 'Unroute'],
						[/ownCollections$/, 'ownCollections'],
						[/Client$/, 'Client'],
						[/cloneNode$/, 'cloneNode'],
						[/deferred$/, 'deferred'],
						[/longEntryNatives$/, 'longEntryNatives'],
						[/modules\/Context$/, 'Context'],
						[/modules\/DOMHooks$/, 'DOMHooks'],
						[/modules\/MutationObserver$/, 'MutationObserver'],
					];
					for (const [filter, path] of stubMap) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							csp: `
								export const BLOB_COPIES = new WeakMap();
								export function governing(policy, directive) {
									const sources = policy.directives.get(directive);
									return sources ? { name: directive, sources } : null;
								}
								export function governsWorkerRequests() { return false; }
								export function trustedTypesRequired() { return false; }
							`,
							cspJudge: `
								export function codeAllows(sources, directive, item) {
									if (sources.includes("'none'")) return false;
									if (item.parser) return sources.includes("'unsafe-inline'");
									return sources.includes("'unsafe-inline'");
								}
								export function hashMatches() { return false; }
								export function hostsApply() { return false; }
								export function inlineAllowed(sources) { return sources.includes("'unsafe-inline'"); }
								export function integrityMatches() { return true; }
							`,
							cspSources: `export function sourcesMatch() { return false; }`,
							functionSource: `
								export function keptText() { return ''; }
								export function sourceKey(s) { return 'key:' + s; }
							`,
							rewriteHTML: `
								export function routeHTML(url, base, cfg, a, b, judged) {
									return 'routed:' + (url.href || url) + ':judged=' + Boolean(judged);
								}
							`,
							routeURL: `export function proxyBlobURL(u) { return u; }`,
							sha: `export function digest() { return 'HASH'; }`,
							StompURL: `export default class StompURL { constructor(u) { this.href = u.href; } }`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `export default class UnrouteModule {}`,
							ownCollections: `
								export class LazySet extends Set {}
								export class LazyWeakMap extends WeakMap {}
							`,
							Client: `
								export const timers = [];
								export function nativeGetAttribute(name) { return this.attrs?.[name] ?? null; }
								export function nativeQuerySelectorAll(sel) { return this._matched ?? []; }
								export function nativeRemoveAttribute(name) {
									this.removed ??= [];
									this.removed.push(name);
									if (this.attrs) delete this.attrs[name];
								}
								export function nativeSetTimeout(fn) {
									timers.push(fn);
									return timers.length;
								}
								export function nonceOf() { return ''; }
							`,
							cloneNode: `
								export function nativeGetAttributeNames() { return Object.keys(this.attrs ?? {}); }
								export function nativeNodeType() { return this.nodeType ?? 0; }
							`,
							deferred: `
								export const dispatched = [];
								export const reports = [];
								export function deferred(name) {
									if (name === 'dispatchViolation') {
										return (...args) => dispatched.push(args);
									}
									if (name === 'deliverReport') {
										return (...args) => reports.push(args);
									}
									if (name === 'madeReport') {
										return { report: (...args) => reports.push(args) };
									}
									throw new Error('unexpected deferred: ' + name);
								}
							`,
							longEntryNatives: `
								export function nativeContentWindow() { return this.contentWindow ?? null; }
								export function nativeFrameElement() { return this.frameElement ?? null; }
							`,
							Context: `
								export const consoleLog = [];
								export function nativeConsoleError(msg) { consoleLog.push(['error', msg]); }
								export function nativeConsoleInfo(msg) { consoleLog.push(['info', msg]); }
							`,
							DOMHooks: `
								export const applied = [];
								export function appliedAttribute(el, name, val) { applied.push({ el, name, val }); }
								export const nativeElement = {
									setAttribute(name, val) {
										this.attrs ??= {};
										this.attrs[name] = val;
									},
								};
							`,
							MutationObserver: `
								export function hiddenMutation(fn) { return fn(); }
								export function markerPrefix() { return 'data-s-'; }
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

function makeClient(policies, overrides = {}) {
	const consoleCalls = [];
	const global = {
		SecurityPolicyViolationEvent: function () {},
		location: { protocol: 'https:' },
		document: { documentElement: null },
		parent: null,
		console: {
			error: (m) => consoleCalls.push(['error', m]),
			info: (m) => consoleCalls.push(['info', m]),
		},
	};
	global.parent = global;
	const unrouteModule = {
		madeReports: new Set(),
		callerSite: () => ({
			filename: 'https://a.example/app.js',
			lineno: 3,
			colno: 7,
		}),
	};
	const proxyModule = {};
	return {
		consoleCalls,
		client: {
			global,
			names: { client: '__stomp' },
			url: { url: new URL('https://a.example/page') },
			baseHref: 'https://a.example/page',
			config: {},
			nestedRoute: false,
			codeEnforced: true,
			quietRefusal: false,
			markupCopy: false,
			referrerOf: () => 'https://ref.example/',
			pagePolicies: () => policies,
			atBase: (u) => u,
			encodingParse: (s, b) => new URL(s, b),
			targetWindow: () => null,
			frameNamed: () => null,
			namedWindow: () => null,
			getModule: (cls) =>
				cls.name === 'ProxyModule' ? proxyModule : unrouteModule,
			...overrides,
		},
	};
}

test('policyChecks.refusedNow checks enforced script-src-elem directives', async () => {
	const { policyChecks } = await loadPolicyChecks();

	const enforceNone = {
		policy: {
			text: "script-src-elem 'none'",
			disposition: 'enforce',
			directives: new Map([['script-src-elem', ["'none'"]]]),
		},
		self: new URL('https://a.example/'),
	};
	const reportNone = {
		policy: {
			text: "script-src-elem 'none'",
			disposition: 'report',
			directives: new Map([['script-src-elem', ["'none'"]]]),
		},
		self: new URL('https://a.example/'),
	};

	assert.equal(policyChecks.refusedNow(makeClient([]).client), false);
	assert.equal(policyChecks.refusedNow(makeClient([reportNone]).client), false);
	assert.equal(policyChecks.refusedNow(makeClient([enforceNone]).client), true);
});

test('policyChecks.parsedHandlers and writtenHandlers strip refused marked handlers', async () => {
	const { policyChecks } = await loadPolicyChecks();
	const enforceNone = {
		policy: {
			text: "script-src-attr 'none'",
			disposition: 'enforce',
			directives: new Map([['script-src-attr', ["'none'"]]]),
		},
		self: new URL('https://a.example/'),
	};
	const { client } = makeClient([enforceNone]);

	const el = {
		attrs: {
			'data-s-onclick': 'alert(1)',
			onclick: 'rewritten()',
			'data-s-parsed': 'w',
		},
		removed: [],
	};
	const refused = policyChecks.parsedHandlers(client, el, true);
	assert.deepEqual(refused, ['key:alert(1)']);
	assert.deepEqual(el.removed, ['onclick']);

	const el2 = {
		attrs: {
			'data-s-onload': 'bad()',
			onload: 'bad()',
			'data-s-parsed': 'w',
		},
		removed: [],
	};
	const doc = {
		documentElement: {
			_matched: [el2],
		},
	};
	policyChecks.writtenHandlers(client, doc);
	assert.deepEqual(el2.removed, ['data-s-parsed', 'onload']);
});

test('policyChecks.jsStarts returns judged route for enforced policy and updates owner attribute', async () => {
	const { policyChecks } = await loadPolicyChecks();
	const enforceNone = {
		policy: {
			text: "script-src-elem 'none'",
			disposition: 'enforce',
			directives: new Map([['script-src-elem', ["'none'"]]]),
		},
		self: new URL('https://a.example/'),
	};
	const { client, consoleCalls } = makeClient([enforceNone]);
	policyChecks.openedConsole(client.global);

	const link = {
		localName: 'a',
		attrs: { href: 'javascript:alert(1)' },
	};
	const judged = policyChecks.jsStarts(
		client,
		'_self',
		'javascript:alert(1)',
		{ defaultPrevented: false },
		link,
	);
	assert.equal(judged, 'routed:javascript:alert(1):judged=true');
	assert.equal(link.attrs.href, judged);
	assert.equal(consoleCalls.length, 0);
});
