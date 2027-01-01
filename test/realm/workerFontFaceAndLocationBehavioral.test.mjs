import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

async function loadModule(relPath) {
	const result = await esbuild.build({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stubs',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/Client$/ }, () => ({
						path: 'client-stub',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/\.\.\/modules\/Proxy$/ }, () => ({
						path: 'proxy-stub',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/\.\.\/modules\/Access$/ }, () => ({
						path: 'access-stub',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents:
							args.path === 'client-stub'
								? 'export default class WorkerClient {}'
								: args.path === 'access-stub'
									? 'export function setGlobalProxy(target, name, proxy, names) { target[names.globalProxy] = proxy; target[names.globalName] = name; }'
									: 'export default class ProxyModule {}',
						loader: 'js',
					}));
				},
			},
		],
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports.default;
}

test('WorkerFontFaceModule enforces new and qualifies rewritten url() sources in blob workers', async () => {
	const WorkerFontFaceModule = await loadModule(
		'src/inject/worker/modules/FontFace.ts',
	);
	const { default: StompURL } = await esbuild
		.build({
			entryPoints: [path.join(root, 'src/StompURL.ts')],
			bundle: true,
			format: 'cjs',
			platform: 'node',
			write: false,
		})
		.then((res) => {
			const m = { exports: {} };
			new Function('require', 'module', 'exports', res.outputFiles[0].text)(
				require,
				m,
				m.exports,
			);
			return m.exports;
		});
	const { default: GenericCodec } = await esbuild
		.build({
			entryPoints: [path.join(root, 'src/Codecs.ts')],
			bundle: true,
			format: 'cjs',
			platform: 'node',
			write: false,
		})
		.then((res) => {
			const m = { exports: {} };
			new Function('require', 'module', 'exports', res.outputFiles[0].text)(
				require,
				m,
				m.exports,
			);
			return m.exports;
		});

	const seen = [];
	class FakeFontFace {
		constructor(family, source) {
			seen.push({ family, source });
			this.family = family;
			this.source = source;
		}
	}
	const fakeGlobal = {
		FontFace: FakeFontFace,
		location: { protocol: 'blob:', origin: 'https://proxy.test' },
	};
	const proxyStub = {
		wrapFunction: (fn, handler) =>
			function (...args) {
				return handler(fn, this, args, new.target);
			},
	};
	const client = {
		global: fakeGlobal,
		url: new StompURL('https://site.test/app/', new GenericCodec(), '/stomp/'),
		originOf: () => 'https://proxy.test',
		getModule: () => proxyStub,
	};

	new WorkerFontFaceModule(client).apply();

	assert.throws(() => fakeGlobal.FontFace('Inter', 'url(/f.woff2)'), TypeError);
	const f = new fakeGlobal.FontFace('Inter', 'url("/fonts/inter.woff2")');
	assert.equal(f.family, 'Inter');
	assert.match(seen[0].source, /^url\("https:\/\/proxy\.test\/stomp\//);
});

test('WorkerLocationModule spoofs stand-in, origin, and strips @nativeKey from name', async () => {
	const WorkerLocationModule = await loadModule(
		'src/inject/worker/modules/Location.ts',
	);
	const names = {
		access: '$s$a',
		client: '$s$c',
		globalProxy: '$s$g',
		globalName: '$s$n',
	};

	class FakeWorkerLocation {
		constructor(href) {
			this._href = href;
		}
		get href() {
			return this._href;
		}
		get origin() {
			return new URL(this._href).origin;
		}
		get protocol() {
			return new URL(this._href).protocol;
		}
		get host() {
			return new URL(this._href).host;
		}
		get hostname() {
			return new URL(this._href).hostname;
		}
		get port() {
			return new URL(this._href).port;
		}
		get pathname() {
			return new URL(this._href).pathname;
		}
		get search() {
			return new URL(this._href).search;
		}
		get hash() {
			return new URL(this._href).hash;
		}
		toString() {
			return this._href;
		}
	}

	const nativeLocation = new FakeWorkerLocation(
		'https://proxy.test/stomp/js/worker.js',
	);
	const fakeGlobal = {
		URL,
		WorkerLocation: FakeWorkerLocation,
		location: nativeLocation,
		get origin() {
			return 'https://proxy.test';
		},
		get name() {
			return 'shared@key123';
		},
	};
	const proxyStub = {
		wrapFunction: (fn, handler) =>
			function (...args) {
				return handler(fn, this, args);
			},
	};
	const client = {
		global: fakeGlobal,
		names,
		nativeKey: 'key123',
		url: {
			url: new URL('https://site.test/worker.js?v=1#h'),
			toString: () => 'https://site.test/worker.js?v=1#h',
		},
		getModule: () => proxyStub,
	};

	new WorkerLocationModule(client).apply();

	const standIn = nativeLocation[names.globalProxy];
	assert.ok(standIn);
	assert.equal(nativeLocation[names.globalName], 'location');
	assert.equal(standIn.href, 'https://site.test/worker.js?v=1#h');
	assert.equal(standIn.origin, 'https://site.test');
	assert.equal(standIn.pathname, '/worker.js');
	assert.equal(standIn.toString(), 'https://site.test/worker.js?v=1#h');
	assert.equal(nativeLocation.href, 'https://proxy.test/stomp/js/worker.js');
	assert.equal(fakeGlobal.origin, 'https://site.test');
	assert.equal(fakeGlobal.name, 'shared');
});
