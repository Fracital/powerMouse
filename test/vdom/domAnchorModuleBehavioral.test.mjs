import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadAnchorModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as AnchorModule } from './src/inject/dom/modules/Anchor.ts';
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
				name: 'anchor-stubs',
				setup(build) {
					const stubs = [
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/ownCollections$/, 'ownCollections'],
						[/Client$/, 'Client'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							ownCollections: `export class LazyWeakMap extends WeakMap {}`,
							Client: `export default class DocumentClient {}`,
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
	return mod.AnchorModule;
}

const URL_PARTS = [
	'origin',
	'protocol',
	'username',
	'password',
	'host',
	'hostname',
	'port',
	'pathname',
	'search',
	'hash',
];

function makeLinkClass() {
	class FakeLink {
		constructor(href = '') {
			this._href = href;
			this._writes = [];
		}
		get href() {
			return this._href;
		}
		setAttribute(name, value) {
			this._writes.push([name, value]);
			if (name === 'href') this._href = String(value);
		}
		toString() {
			return 'native-toString';
		}
	}
	for (const part of URL_PARTS) {
		Object.defineProperty(FakeLink.prototype, part, {
			configurable: true,
			get() {
				if (!(this instanceof FakeLink))
					throw new TypeError('Illegal invocation');
				return 'native-' + part;
			},
			set:
				part === 'origin'
					? undefined
					: function () {
							throw new Error('native setter should not run');
						},
		});
	}
	return FakeLink;
}

test('AnchorModule reads and updates URL parts from page href on anchor and area elements', async () => {
	const AnchorModule = await loadAnchorModule();
	const FakeAnchor = makeLinkClass();
	const FakeArea = makeLinkClass();
	const proxyModule = {
		wrapFunction: (native, wrap) =>
			function (...args) {
				return wrap(native, this, args);
			},
	};
	const global = {
		URL,
		HTMLAnchorElement: FakeAnchor,
		HTMLAreaElement: FakeArea,
	};
	new AnchorModule({ global, getModule: () => proxyModule }).apply();

	const a = new FakeAnchor('https://user:pw@sub.example.com:8443/dir?q=1#top');
	assert.equal(a.origin, 'https://sub.example.com:8443');
	assert.equal(a.protocol, 'https:');
	assert.equal(a.username, 'user');
	assert.equal(a.password, 'pw');
	assert.equal(a.host, 'sub.example.com:8443');
	assert.equal(a.hostname, 'sub.example.com');
	assert.equal(a.port, '8443');
	assert.equal(a.pathname, '/dir');
	assert.equal(a.search, '?q=1');
	assert.equal(a.hash, '#top');
	assert.equal(a.toString(), a.href);

	// Cached URL hit when href is unchanged, invalidated when href changes
	a.pathname = '/next';
	assert.deepEqual(a._writes, [
		['href', 'https://user:pw@sub.example.com:8443/next?q=1#top'],
	]);
	assert.equal(a.pathname, '/next');

	// Area element uses same hook logic
	const area = new FakeArea('https://area.example/map');
	assert.equal(area.hostname, 'area.example');
	area.hash = '#spot';
	assert.equal(area.href, 'https://area.example/map#spot');

	// Empty/invalid href returns ':' for protocol and '' for other parts
	const empty = new FakeAnchor('');
	assert.equal(empty.protocol, ':');
	assert.equal(empty.hostname, '');
	const bad = new FakeAnchor('http://[::1');
	assert.equal(bad.protocol, ':');
	assert.equal(bad.pathname, '');

	// Setting a part on an empty href is a no-op
	empty.pathname = '/ignored';
	assert.deepEqual(empty._writes, []);

	// Non-link receiver throws TypeError from native getter
	const protoGetter = Reflect.getOwnPropertyDescriptor(
		FakeAnchor.prototype,
		'pathname',
	).get;
	assert.throws(() => protoGetter.call({}), TypeError);
});
