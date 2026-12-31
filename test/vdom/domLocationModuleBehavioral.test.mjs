import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadLocationModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as LocationModule } from './src/inject/dom/modules/Location.ts';
				export { proxies } from './src/inject/modules/Access';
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
				name: 'location-stubs',
				setup(build) {
					const stubs = [
						[/rewriteHTML$/, 'rewriteHTML'],
						[/StompURL$/, 'StompURL'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Access$/, 'Access'],
						[/modules\/Proxy$/, 'Proxy'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/siteWindows$/, 'siteWindows'],
						[/Fragment$/, 'Fragment'],
						[/NavigationHint$/, 'NavigationHint'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							rewriteHTML: `export function routeHTML(u) { return 'routed:' + u.href; }`,
							StompURL: `export default class StompURL { constructor(d) { this.href = d.href; } }`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Access: `
								export const proxies = new WeakMap();
								export function setGlobalProxy(real, _name, proxy) { proxies.set(real, proxy); }
							`,
							Proxy: `
								export default class ProxyModule {}
								export function memberName(fn) { return fn._member || fn.name; }
							`,
							nativeErrors: `
								export function failsToParse() { return false; }
								export const withStack = (err) => err;
							`,
							ownCollections: `export class LazyWeakMap extends WeakMap {}`,
							Client: `export default class DocumentClient {}`,
							deferred: `export function deferred() { return () => () => []; }`,
							siteWindows: `export function siteWindows() { return { ancestorsPast: () => [] }; }`,
							Fragment: `export default class FragmentModule {}`,
							NavigationHint: `export default class NavigationHintModule {}`,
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

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

const URL_PARTS = [
	'href',
	'origin',
	'protocol',
	'host',
	'hostname',
	'port',
	'pathname',
	'search',
	'hash',
];

function makeRealLocation(calls, pathname = '/stomp/r/https://a.example/page') {
	let curPathname = pathname;
	const real = {
		assign(u) {
			calls.push(['assign', u]);
		},
		replace(u) {
			calls.push(['replace', u]);
		},
		reload() {
			calls.push(['reload']);
		},
		toString() {
			return 'raw';
		},
	};
	for (const part of URL_PARTS) {
		const get = function () {
			return part === 'pathname' ? curPathname : 'raw-' + part;
		};
		get._member = part;
		const set = function (v) {
			if (part === 'pathname') curPathname = v;
		};
		set._member = part;
		Object.defineProperty(real, part, {
			configurable: true,
			enumerable: true,
			get,
			set: part === 'origin' ? undefined : set,
		});
	}
	return real;
}

test('LocationModule reads/validates URL parts, replaces during load, and fixes inline reloads', async () => {
	const { LocationModule, proxies } = await loadLocationModule();
	const calls = [];
	const hints = [];
	const real = makeRealLocation(calls);
	class FakeLocation {}
	const global = {
		URL,
		DOMException: FakeDOMException,
		Location: FakeLocation,
		location: real,
		document: { readyState: 'loading' },
	};
	const client = {
		global,
		names: { globalProxy: '__gp', globalName: '__gn' },
		locationHref: 'https://a.example:8443/dir/page?q=1',
		baseHref: 'https://a.example:8443/dir/page?q=1',
		url: { url: new URL('https://a.example:8443/dir/page?q=1') },
		location: { toString: () => 'https://a.example:8443/dir/page?q=1' },
		directory: '/stomp/',
		config: {},
		nestedRoute: false,
		namedBase: undefined,
		encodingParse: (s, b) => new URL(s, b),
		navigationRoute: (d) => `nav:${d.href}`,
		jsStarts: () => undefined,
		getModule: (cls) =>
			cls.name === 'ProxyModule'
				? proxyModule
				: cls.name === 'NavigationHintModule'
					? { hint: (u) => hints.push(u) }
					: undefined,
	};

	new LocationModule(client).apply();
	const loc = proxies.get(real);
	assert.ok(loc instanceof FakeLocation);

	// Reads all URL parts from client.locationHref
	assert.equal(loc.href, 'https://a.example:8443/dir/page?q=1');
	assert.equal(loc.origin, 'https://a.example:8443');
	assert.equal(loc.protocol, 'https:');
	assert.equal(loc.host, 'a.example:8443');
	assert.equal(loc.hostname, 'a.example');
	assert.equal(loc.port, '8443');
	assert.equal(loc.pathname, '/dir/page');
	assert.equal(loc.search, '?q=1');
	assert.equal(loc.hash, '');
	assert.equal(loc.toString(), client.locationHref);

	// Invalid protocol throws SyntaxError
	assert.throws(
		() => {
			loc.protocol = '123bad:';
		},
		(e) => e instanceof FakeDOMException && e.name === 'SyntaxError',
	);

	// Empty hash when document has no fragment is a no-op
	loc.hash = '';
	assert.equal(calls.length, 0);

	// During load (readyState !== 'complete'), assign() calls real.replace()
	loc.assign('https://b.example/next');
	assert.deepEqual(calls.at(-1), ['replace', 'routed:https://b.example/next']);
	assert.equal(hints.at(-1), 'https://b.example/next');

	// After load, assign() calls real.assign() via navigationRoute
	global.document.readyState = 'complete';
	loc.assign('https://c.example/after');
	assert.deepEqual(calls.at(-1), ['assign', 'nav:https://c.example/after']);

	// Inline document reload replaces with real URL instead of native reload()
	real.pathname = '/stomp/inline:123';
	client.namedBase = 'https://a.example:8443/dir/page?q=1';
	loc.reload();
	assert.deepEqual(calls.at(-1), [
		'replace',
		'routed:https://a.example:8443/dir/page?q=1',
	]);

	// Normal document reload calls native reload()
	real.pathname = '/stomp/r/https://a.example/page';
	loc.reload();
	assert.deepEqual(calls.at(-1), ['reload']);
});
