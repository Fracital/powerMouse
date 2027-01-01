import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWorkerLocation() {
	const out = await esbuild.build({
		stdin: {
			contents: `
				export { default as WorkerLocationModule } from './src/inject/worker/modules/Location';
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
		plugins: [
			{
				name: 'rewriter-lib-stub',
				setup(build) {
					build.onResolve({ filter: /^stomp:rewriter-lib$/ }, () => ({
						path: 'stomp:rewriter-lib',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: 'export default "";',
						loader: 'js',
					}));
				},
			},
		],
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

function makeHarness({
	realHref = 'https://proxy.test/stomp/tab1/worker/https%3A%2F%2Fapp.test%2Fw.js',
	pageUrl = 'https://app.test:8443/assets/w.js?v=1#top',
	nativeKey = 'k9',
	name = 'my-shared@k9',
	fileRoutes = false,
	namedBase = '',
} = {}) {
	const parsedReal = new URL(realHref);
	class FakeWorkerLocation {
		get href() {
			return parsedReal.href;
		}
		get origin() {
			return parsedReal.origin;
		}
		get protocol() {
			return parsedReal.protocol;
		}
		get host() {
			return parsedReal.host;
		}
		get hostname() {
			return parsedReal.hostname;
		}
		get port() {
			return parsedReal.port;
		}
		get pathname() {
			return parsedReal.pathname;
		}
		get search() {
			return parsedReal.search;
		}
		get hash() {
			return parsedReal.hash;
		}
		toString() {
			return parsedReal.href;
		}
	}

	const nativeLocation = new FakeWorkerLocation();
	const scopeProto = {
		get origin() {
			return parsedReal.origin;
		},
		get name() {
			return name;
		},
	};
	const global = Object.create(scopeProto);
	global.URL = URL;
	global.WorkerLocation = FakeWorkerLocation;
	global.location = nativeLocation;

	const proxyModule = {
		wrapFunction(fn, handler) {
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};
	const names = {
		globalProxy: '$s$gp',
		globalName: '$s$gn',
	};
	const client = {
		global,
		names,
		nativeKey,
		fileRoutes,
		namedBase,
		url: new (class Dummy {})(),
		getModule: () => proxyModule,
	};
	return { global, scopeProto, nativeLocation, client, names, pageUrl };
}

test('WorkerLocationModule spoofs all URL parts on empty stand-in, preserves real location, and strips shared worker name suffix', async () => {
	const { WorkerLocationModule, StompURL } = await loadWorkerLocation();
	const h = makeHarness();
	h.client.url = new StompURL(h.pageUrl, plainCodec, '/stomp/tab1/');
	new WorkerLocationModule(h.client).apply();

	const standIn = h.nativeLocation[h.names.globalProxy];
	assert.ok(standIn);
	assert.deepEqual(Reflect.ownKeys(standIn), []);
	assert.equal(standIn.href, h.pageUrl);
	assert.equal(standIn.origin, 'https://app.test:8443');
	assert.equal(standIn.protocol, 'https:');
	assert.equal(standIn.host, 'app.test:8443');
	assert.equal(standIn.hostname, 'app.test');
	assert.equal(standIn.port, '8443');
	assert.equal(standIn.pathname, '/assets/w.js');
	assert.equal(standIn.search, '?v=1');
	assert.equal(standIn.hash, '#top');
	assert.equal(standIn.toString(), h.pageUrl);

	// Native location remains unchanged.
	assert.match(h.nativeLocation.href, /^https:\/\/proxy\.test\/stomp\//);

	// self.origin and self.name reflect spoofed origin and un-suffixed name.
	assert.equal(h.global.origin, 'https://app.test:8443');
	assert.equal(h.global.name, 'my-shared');
	assert.equal(
		Reflect.getOwnPropertyDescriptor(h.scopeProto, 'origin').get.call({}),
		'https://proxy.test',
	);
});

test('WorkerLocationModule rewrites blob: worker URLs and respects fileRoutes bypass', async () => {
	const { WorkerLocationModule, StompURL } = await loadWorkerLocation();

	const blob = makeHarness({
		realHref: 'blob:https://proxy.test/1234-5678',
		pageUrl: 'https://app.test/index.html',
		name: 'plain-name',
	});
	blob.client.url = new StompURL(blob.pageUrl, plainCodec, '/stomp/tab1/');
	new WorkerLocationModule(blob.client).apply();

	const standIn = blob.nativeLocation[blob.names.globalProxy];
	assert.equal(standIn.href, 'blob:https://app.test/1234-5678');
	assert.equal(blob.global.origin, 'https://app.test');
	assert.equal(blob.global.name, 'plain-name');

	const fileEnv = makeHarness({
		realHref: 'blob:https://proxy.test/abcd-ef01',
		pageUrl: 'https://app.test/local.js',
		fileRoutes: true,
		namedBase: 'file:///tmp/app/',
	});
	fileEnv.client.url = new StompURL(
		fileEnv.pageUrl,
		plainCodec,
		'/stomp/tab1/',
	);
	new WorkerLocationModule(fileEnv.client).apply();
	assert.equal(
		fileEnv.nativeLocation[fileEnv.names.globalProxy].href,
		'https://app.test/local.js',
	);
});
