import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadAnchorModule() {
	const result = await esbuild.build({
		entryPoints: ['src/inject/dom/modules/Anchor.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/modules\/Proxy$/ }, () => ({
						path: 'proxy-stub',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/Client$/ }, () => ({
						path: 'client-stub',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export default class Stub {}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

const PARTS = [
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

function makeLinkClass(name, { skipHash = false } = {}) {
	const nativeCalls = [];
	class FakeLink {
		constructor(href) {
			this._href = href;
			this.writes = [];
		}
		get href() {
			return this._href;
		}
		setAttribute(attr, value) {
			this.writes.push([attr, value]);
			if (attr === 'href') this._href = value;
		}
		toString() {
			return 'native-toString';
		}
	}
	Object.defineProperty(FakeLink, 'name', { value: name });
	for (const part of PARTS) {
		if (skipHash && part === 'hash') continue;
		const urlDesc = Reflect.getOwnPropertyDescriptor(URL.prototype, part);
		Object.defineProperty(FakeLink.prototype, part, {
			configurable: true,
			enumerable: true,
			get() {
				nativeCalls.push(['get', name, part, this]);
				if (this._throwReceiver) throw new TypeError('Illegal invocation');
				return `native-${part}`;
			},
			set: urlDesc?.set
				? function (value) {
						nativeCalls.push(['set', name, part, value]);
					}
				: undefined,
		});
	}
	return { FakeLink, nativeCalls };
}

function makeClient({ skipHashOnArea = false } = {}) {
	const anchor = makeLinkClass('HTMLAnchorElement');
	const area = makeLinkClass('HTMLAreaElement', { skipHash: skipHashOnArea });
	const proxyModule = {
		wrapFunction(target, handler) {
			return function (...args) {
				return handler(target, this, args);
			};
		},
	};
	const client = {
		getModule: () => proxyModule,
		global: {
			HTMLAnchorElement: anchor.FakeLink,
			HTMLAreaElement: area.FakeLink,
			URL,
		},
	};
	return { client, anchor, area };
}

test('AnchorModule rewrites URL part getters/setters and toString on anchor and area prototypes', async () => {
	const { default: AnchorModule } = await loadAnchorModule();
	const { client, anchor, area } = makeClient();
	new AnchorModule(client).apply();

	const a = new anchor.FakeLink(
		'https://user:pass@example.com:8443/dir/page?a=1#top',
	);
	assert.equal(a.origin, 'https://example.com:8443');
	assert.equal(a.protocol, 'https:');
	assert.equal(a.username, 'user');
	assert.equal(a.password, 'pass');
	assert.equal(a.host, 'example.com:8443');
	assert.equal(a.hostname, 'example.com');
	assert.equal(a.port, '8443');
	assert.equal(a.pathname, '/dir/page');
	assert.equal(a.search, '?a=1');
	assert.equal(a.hash, '#top');
	assert.equal(a.toString(), a.href);

	// Writing URL parts updates via hooked setAttribute('href', ...).
	a.pathname = '/next';
	a.search = '?b=2';
	a.hash = '#end';
	assert.equal(a.href, 'https://user:pass@example.com:8443/next?b=2#end');
	assert.deepEqual(a.writes, [
		['href', 'https://user:pass@example.com:8443/next?a=1#top'],
		['href', 'https://user:pass@example.com:8443/next?b=2#top'],
		['href', 'https://user:pass@example.com:8443/next?b=2#end'],
	]);

	// origin stays read-only (no setter installed).
	assert.equal(
		Reflect.getOwnPropertyDescriptor(anchor.FakeLink.prototype, 'origin').set,
		undefined,
	);

	// HTMLAreaElement receives the same hooks.
	const r = new area.FakeLink('http://sub.example.org/x?q=9#h');
	assert.equal(r.hostname, 'sub.example.org');
	assert.equal(r.search, '?q=9');
	r.hash = '#z';
	assert.equal(r.href, 'http://sub.example.org/x?q=9#z');
});

test('AnchorModule handles empty/invalid href, bad receivers, and missing descriptors', async () => {
	const { default: AnchorModule } = await loadAnchorModule();
	const errors = [];
	const origError = console.error;
	console.error = (...args) => errors.push(args.join(' '));
	let fx;
	try {
		fx = makeClient({ skipHashOnArea: true });
		new AnchorModule(fx.client).apply();
	} finally {
		console.error = origError;
	}

	assert.equal(errors.length, 1);
	assert.match(errors[0], /hash.*HTMLAreaElement/);

	// Empty or unparseable href invokes native check and returns ':' for protocol, '' otherwise.
	for (const href of ['', 'http:[bad']) {
		const el = new fx.anchor.FakeLink(href);
		assert.equal(el.protocol, ':');
		assert.equal(el.pathname, '');
		assert.equal(el.host, '');
		el.pathname = '/ignored';
		assert.deepEqual(el.writes, []);
	}
	assert.equal(fx.anchor.nativeCalls.length, 8);

	// Bad receiver throws from the native getter check.
	const bad = new fx.anchor.FakeLink('');
	bad._throwReceiver = true;
	assert.throws(() => bad.pathname, { name: 'TypeError' });
	assert.throws(
		() => {
			bad.pathname = '/x';
		},
		{ name: 'TypeError' },
	);
});
