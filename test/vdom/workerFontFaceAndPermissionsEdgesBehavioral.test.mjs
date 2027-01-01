import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWorkerModules() {
	const out = await esbuild.build({
		stdin: {
			contents: `
				export { default as WorkerFontFaceModule } from './src/inject/worker/modules/FontFace';
				export { default as WorkerPermissionsModule } from './src/inject/worker/modules/Permissions';
				export { default as StompURL } from './src/StompURL';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

const plainCodec = {
	encode: (s) => encodeURIComponent(s),
	decode: (s) => decodeURIComponent(s),
	encodeStable: (s) => encodeURIComponent(s),
};

function makeProxyModule() {
	return {
		wrapFunction(fn, handler, construct) {
			return construct
				? function (...args) {
						return handler(fn, this, args, new.target);
					}
				: function (...args) {
						return handler(fn, this, args);
					};
		},
	};
}

test('WorkerFontFaceModule rewrites CSS url(), qualifies blob:/data: origins, and rejects call without new', async () => {
	const { WorkerFontFaceModule, StompURL } = await loadWorkerModules();
	const proxyModule = makeProxyModule();

	// Missing FontFace is a no-op.
	const emptyGlobal = {
		location: { protocol: 'https:', origin: 'https://proxy.test' },
	};
	new WorkerFontFaceModule({
		global: emptyGlobal,
		url: new StompURL('https://app.test/w.js', plainCodec, '/stomp/tab1/'),
		originOf: () => 'https://proxy.test',
		getModule: () => proxyModule,
	}).apply();
	assert.equal(emptyGlobal.FontFace, undefined);

	// Standard https: worker rewrites relative url() without adding proxy origin.
	const created = [];
	class FakeFontFace {
		constructor(family, source) {
			this.family = family;
			this.source = source;
			created.push(this);
		}
	}
	const httpGlobal = {
		FontFace: FakeFontFace,
		location: { protocol: 'https:', origin: 'https://proxy.test' },
	};
	new WorkerFontFaceModule({
		global: httpGlobal,
		url: new StompURL(
			'https://app.test/assets/w.js',
			plainCodec,
			'/stomp/tab1/',
		),
		originOf: () => 'https://proxy.test',
		getModule: () => proxyModule,
	}).apply();

	assert.throws(
		() => httpGlobal.FontFace('MyFont', 'url("./f.woff2")'),
		/Please use the 'new' operator/,
	);

	const f1 = new httpGlobal.FontFace('MyFont', 'url("./f.woff2")');
	assert.match(f1.source, /^url\("\/stomp\/tab1\/.*f\.woff2/);

	// Non-string source passes through untouched.
	const buf = new ArrayBuffer(4);
	const f2 = new httpGlobal.FontFace('BufFont', buf);
	assert.equal(f2.source, buf);

	// blob: worker qualifies root-relative route with proxy origin.
	const blobGlobal = {
		FontFace: FakeFontFace,
		location: { protocol: 'blob:', origin: 'https://proxy.test' },
	};
	new WorkerFontFaceModule({
		global: blobGlobal,
		url: new StompURL(
			'https://app.test/assets/w.js',
			plainCodec,
			'/stomp/tab1/',
		),
		originOf: () => 'https://proxy.test',
		getModule: () => proxyModule,
	}).apply();
	const f3 = new blobGlobal.FontFace('BlobFont', 'url("./f.woff2")');
	assert.match(
		f3.source,
		/^url\("https:\/\/proxy\.test\/stomp\/tab1\/.*f\.woff2/,
	);
});

test('WorkerPermissionsModule overrides simulated permissions.query() state and ignores malformed partition', async () => {
	const { WorkerPermissionsModule, StompURL } = await loadWorkerModules();
	const proxyModule = makeProxyModule();

	class FakeStatus extends EventTarget {
		get state() {
			return 'prompt';
		}
	}
	class FakePermissions {
		async query(desc) {
			const status = new FakeStatus();
			status._name = desc?.name;
			return status;
		}
	}

	// Malformed ^partition returns early without hooking Permissions.
	const badGlobal = {
		Permissions: FakePermissions,
		PermissionStatus: FakeStatus,
		location: { protocol: 'https:', origin: 'https://proxy.test' },
	};
	const origQuery = FakePermissions.prototype.query;
	new WorkerPermissionsModule({
		global: badGlobal,
		partition: '^not-a-valid-url',
		directory: '/stomp/tab1/',
		url: new StompURL('https://app.test/w.js', plainCodec, '/stomp/tab1/'),
		originOf: () => 'https://proxy.test',
		nativeFetch: async () => ({ ok: false }),
		getModule: () => proxyModule,
	}).apply();
	assert.equal(FakePermissions.prototype.query, origQuery);

	// Valid worker hooks query() and returns site state from permission route.
	const asked = [];
	const goodGlobal = {
		Event,
		EventTarget,
		Permissions: FakePermissions,
		PermissionStatus: FakeStatus,
		location: { protocol: 'https:', origin: 'https://proxy.test' },
	};
	new WorkerPermissionsModule({
		global: goodGlobal,
		partition: '^https://top.example',
		directory: '/stomp/tab1/',
		url: new StompURL('https://app.test/w.js', plainCodec, '/stomp/tab1/'),
		originOf: () => 'https://proxy.test',
		nativeFetch: async (url, init) => {
			asked.push({ url, body: JSON.parse(init.body) });
			return {
				ok: true,
				async json() {
					return { states: { camera: 'granted', notifications: 'denied' } };
				},
			};
		},
		getModule: () => proxyModule,
	}).apply();

	const perms = new FakePermissions();
	const cam = await perms.query({ name: 'camera' });
	const geo = await perms.query({ name: 'geolocation' });
	assert.equal(cam.state, 'granted');
	assert.equal(geo.state, 'prompt');
	assert.equal(asked.length, 1);
	assert.equal(asked[0].body.site, 'https://top.example');
});
