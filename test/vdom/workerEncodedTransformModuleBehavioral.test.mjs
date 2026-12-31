import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadEncodedTransform() {
	const outDir = join(
		tmpdir(),
		`stomp-worker-encoded-transform-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'EncodedTransform.mjs');
	const outProto = join(outDir, 'protocol.mjs');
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
			entryPoints: ['src/inject/worker/modules/EncodedTransform.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			plugins: [rewriterLibStub],
			outfile: outFile,
		}),
		esbuild.build({
			entryPoints: ['src/rtc/protocol.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outProto,
		}),
	]);
	const [mod, proto] = await Promise.all([
		import(pathToFileURL(outFile).href),
		import(pathToFileURL(outProto).href),
	]);
	return {
		EncodedTransformModule: mod.default,
		TRANSFORM_KEY: proto.TRANSFORM_KEY,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('inject worker EncodedTransformModule wraps injected transformers and leaves native ones alone', async () => {
	const { EncodedTransformModule, TRANSFORM_KEY, cleanup } =
		await loadEncodedTransform();
	const ch = new MessageChannel();
	try {
		const optsMap = new WeakMap();
		const nativeReadable = new ReadableStream();
		const nativeWritable = new WritableStream();
		class FakeRTCRtpScriptTransformer {
			get options() {
				return optsMap.get(this);
			}
			get readable() {
				return nativeReadable;
			}
			get writable() {
				return nativeWritable;
			}
		}

		class FakeAudioFrame {
			constructor() {
				this.type = 'key';
			}
		}
		class FakeVideoFrame {
			constructor() {
				this.type = 'key';
			}
		}

		const global = {
			onrtctransform: null,
			RTCRtpScriptTransformer: FakeRTCRtpScriptTransformer,
			RTCEncodedAudioFrame: FakeAudioFrame,
			RTCEncodedVideoFrame: FakeVideoFrame,
			BroadcastChannel,
			DOMException,
			EventTarget,
			MessageChannel,
			MessageEvent,
			MessagePort,
			Performance: performance.constructor,
			performance,
			Promise,
			ReadableStream,
			ReadableStreamDefaultController,
			ReadableStreamDefaultReader,
			WritableStream,
			WritableStreamDefaultWriter,
			ArrayBuffer,
			Object,
			Array,
			Map,
			Set,
			WeakMap,
			TypeError,
			Reflect,
		};

		const proxyModule = {
			wrapFunction: (target, handler) =>
				new Proxy(target, {
					apply(t, thisArg, args) {
						return handler(t, thisArg, args);
					},
				}),
		};

		new EncodedTransformModule({
			global,
			getModule: () => proxyModule,
		}).apply();

		// Transformer without TRANSFORM_KEY port stays native
		const nativeTx = new FakeRTCRtpScriptTransformer();
		optsMap.set(nativeTx, { plain: true });
		assert.deepEqual(nativeTx.options, { plain: true });
		assert.equal(nativeTx.readable, nativeReadable);
		assert.equal(nativeTx.writable, nativeWritable);

		// Transformer with TRANSFORM_KEY port exposes unwrapped options and custom streams
		const proxiedTx = new FakeRTCRtpScriptTransformer();
		optsMap.set(proxiedTx, {
			[TRANSFORM_KEY]: ch.port1,
			options: { mode: 'e2ee' },
		});
		assert.deepEqual(proxiedTx.options, { mode: 'e2ee' });
		assert.notEqual(proxiedTx.readable, nativeReadable);
		assert.notEqual(proxiedTx.writable, nativeWritable);
		assert.ok(proxiedTx.readable instanceof ReadableStream);
		assert.ok(proxiedTx.writable instanceof WritableStream);
	} finally {
		ch.port1.close();
		ch.port2.close();
		cleanup();
	}
});
