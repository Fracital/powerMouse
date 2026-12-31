import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-worker-loc-ff-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outLoc = join(outDir, 'Location.mjs');
	const outFf = join(outDir, 'FontFace.mjs');
	const outUrl = join(outDir, 'StompURL.mjs');
	const outCodecs = join(outDir, 'Codecs.mjs');
	const rewriterLibStub = {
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
	};
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/inject/worker/modules/Location.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			plugins: [rewriterLibStub],
			outfile: outLoc,
		}),
		esbuild.build({
			entryPoints: ['src/inject/worker/modules/FontFace.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outFf,
		}),
		esbuild.build({
			entryPoints: ['src/StompURL.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outUrl,
		}),
		esbuild.build({
			entryPoints: ['src/Codecs.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outCodecs,
		}),
	]);
	const [locMod, ffMod, urlMod, codecMod] = await Promise.all([
		import(pathToFileURL(outLoc).href),
		import(pathToFileURL(outFf).href),
		import(pathToFileURL(outUrl).href),
		import(pathToFileURL(outCodecs).href),
	]);
	return {
		WorkerLocationModule: locMod.default,
		WorkerFontFaceModule: ffMod.default,
		StompURL: urlMod.default,
		GenericCodec: codecMod.default,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function makeFakeProxyModule() {
	return {
		wrapFunction: (target, handler, construct) => {
			if (construct) {
				return new Proxy(target, {
					construct(t, args, newTarget) {
						return handler(t, undefined, args, newTarget);
					},
					apply(t, thisArg, args) {
						return handler(t, thisArg, args, undefined);
					},
				});
			}
			return new Proxy(target, {
				apply(t, thisArg, args) {
					return handler(t, thisArg, args, undefined);
				},
			});
		},
	};
}

test('inject worker Location and FontFace modules behavioral', async () => {
	const {
		WorkerLocationModule,
		WorkerFontFaceModule,
		StompURL,
		GenericCodec,
		cleanup,
	} = await loadModules();
	try {
		const codec = new GenericCodec('k');
		const url = new StompURL(
			'https://app.example/workers/app.js?v=1#top',
			codec,
			'/stomp/id/',
		);

		// WorkerLocationModule
		class FakeWorkerLocation {}
		const realHref = 'https://proxy.example/stomp/id/script/abc';
		const nativeLocation = new FakeWorkerLocation();
		const partNames = [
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
		for (const part of partNames) {
			Object.defineProperty(FakeWorkerLocation.prototype, part, {
				get() {
					return new URL(realHref)[part];
				},
				configurable: true,
			});
		}
		Object.defineProperty(FakeWorkerLocation.prototype, 'toString', {
			value() {
				return this.href;
			},
			configurable: true,
		});

		const global = {
			WorkerLocation: FakeWorkerLocation,
			URL,
			location: nativeLocation,
		};
		Object.defineProperty(global, 'origin', {
			get: () => 'https://proxy.example',
			configurable: true,
		});
		Object.defineProperty(global, 'name', {
			get: () => 'worker-one@native-key-1',
			configurable: true,
		});
		const proxyModule = makeFakeProxyModule();
		const locClient = {
			global,
			url,
			nativeKey: 'native-key-1',
			fileRoutes: false,
			namedBase: undefined,
			names: {
				access: '$a',
				client: '$c',
				globalProxy: '$g',
				globalName: '$n',
			},
			getModule: () => proxyModule,
		};
		new WorkerLocationModule(locClient).apply();

		// Real native location stays unspoofed
		assert.equal(nativeLocation.href, realHref);
		// Spoofed stand-in returns page URL parts
		const standIn =
			global.$g?.location ?? Object.getOwnPropertyDescriptor(global, 'origin');
		assert.ok(standIn);
		assert.equal(global.origin, 'https://app.example');
		// SharedWorker name strips @nativeKey suffix
		assert.equal(global.name, 'worker-one');

		// WorkerFontFaceModule
		const constructed = [];
		function FakeFontFace(family, src, descriptors) {
			constructed.push({ family, src, descriptors });
			this.family = family;
			this.src = src;
		}
		const ffGlobal = {
			FontFace: FakeFontFace,
			location: {
				protocol: 'blob:',
				origin: 'https://proxy.example',
			},
		};
		const ffClient = {
			global: ffGlobal,
			url,
			originOf: () => 'https://proxy.example',
			getModule: () => proxyModule,
		};
		new WorkerFontFaceModule(ffClient).apply();

		assert.throws(
			() => ffGlobal.FontFace('Inter', 'url("f.woff2")'),
			TypeError,
		);
		const face = new ffGlobal.FontFace('Inter', 'url("/fonts/inter.woff2")');
		assert.equal(face.family, 'Inter');
		assert.equal(constructed.length, 1);
		assert.match(constructed[0].src, /https:\/\/proxy\.example\/stomp\/id\//);
	} finally {
		cleanup();
	}
});
