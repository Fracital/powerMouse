import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEncodedTransform() {
	const out = await esbuild.build({
		stdin: {
			contents: `
				export { default as EncodedTransformModule } from './src/inject/worker/modules/EncodedTransform';
				export { TRANSFORM_KEY } from './src/rtc/protocol';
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

function makeFakeGlobal() {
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
	return {
		onrtctransform: null,
		RTCEncodedAudioFrame: FakeAudioFrame,
		RTCEncodedVideoFrame: FakeVideoFrame,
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
}

function makeClient(global) {
	const proxyModule = {
		wrapFunction(fn, handler) {
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};
	return {
		global,
		getModule() {
			return proxyModule;
		},
	};
}

test('EncodedTransformModule is a no-op without onrtctransform or RTCEncodedAudioFrame', async () => {
	const { EncodedTransformModule } = await loadEncodedTransform();

	let called = false;
	const noEventGlobal = {
		get RTCRtpScriptTransformer() {
			called = true;
			return undefined;
		},
	};
	new EncodedTransformModule(makeClient(noEventGlobal)).apply();
	assert.equal(called, false);

	class FakeTransformer {
		get options() {
			return {};
		}
	}
	const origOptions = Reflect.getOwnPropertyDescriptor(
		FakeTransformer.prototype,
		'options',
	).get;
	const noAudioGlobal = makeFakeGlobal();
	delete noAudioGlobal.RTCEncodedAudioFrame;
	noAudioGlobal.RTCRtpScriptTransformer = FakeTransformer;
	new EncodedTransformModule(makeClient(noAudioGlobal)).apply();
	assert.equal(
		Reflect.getOwnPropertyDescriptor(FakeTransformer.prototype, 'options').get,
		origOptions,
	);
});

test('EncodedTransformModule caches injected and native transformers and preserves receiver checks', async () => {
	const { EncodedTransformModule, TRANSFORM_KEY } =
		await loadEncodedTransform();
	const ch = new MessageChannel();
	try {
		const optsMap = new WeakMap();
		const nativeReadable = new ReadableStream();
		const nativeWritable = new WritableStream();
		let nativeOptionsReads = 0;

		class FakeTransformer {
			get options() {
				if (!(this instanceof FakeTransformer)) {
					throw new TypeError('Illegal invocation');
				}
				nativeOptionsReads++;
				return optsMap.get(this);
			}
			get readable() {
				if (!(this instanceof FakeTransformer)) {
					throw new TypeError('Illegal invocation');
				}
				return nativeReadable;
			}
			get writable() {
				if (!(this instanceof FakeTransformer)) {
					throw new TypeError('Illegal invocation');
				}
				return nativeWritable;
			}
		}

		const global = makeFakeGlobal();
		global.RTCRtpScriptTransformer = FakeTransformer;
		new EncodedTransformModule(makeClient(global)).apply();

		// Injected transformer caches options/readable/writable on first read.
		const injected = new FakeTransformer();
		const pageOpts = { key: 'e2ee' };
		optsMap.set(injected, { [TRANSFORM_KEY]: ch.port1, options: pageOpts });
		assert.equal(injected.options, pageOpts);
		assert.equal(nativeOptionsReads, 1);
		const r1 = injected.readable;
		const w1 = injected.writable;
		assert.equal(injected.readable, r1);
		assert.equal(injected.writable, w1);
		assert.notEqual(r1, nativeReadable);
		assert.notEqual(w1, nativeWritable);
		assert.equal(nativeOptionsReads, 1);

		// Non-injected transformer (non-MessagePort value) falls back and is cached.
		const plain = new FakeTransformer();
		optsMap.set(plain, { [TRANSFORM_KEY]: 'not-a-port', options: pageOpts });
		assert.equal(plain.readable, nativeReadable);
		assert.equal(plain.writable, nativeWritable);
		assert.equal(nativeOptionsReads, 2);

		// Bad receiver throws native TypeError.
		const badGet = Reflect.getOwnPropertyDescriptor(
			FakeTransformer.prototype,
			'options',
		).get;
		assert.throws(() => badGet.call({}), TypeError);
		assert.throws(() => badGet.call(null), TypeError);
	} finally {
		ch.port1.close();
		ch.port2.close();
	}
});
