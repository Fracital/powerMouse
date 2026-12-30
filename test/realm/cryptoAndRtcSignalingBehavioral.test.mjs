import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualCrypto } from './src/realm/mdnStreamsCrypto.ts';
				export { VirtualRTCSignalingContext } from './src/realm/mdnWebAudioRtc.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('VirtualCrypto and VirtualRTCSignalingContext behavioral', () => {
	test('VirtualCrypto fills integer views, validates type and quota, and generates UUID v4', async () => {
		const { VirtualCrypto } = await loadModules();
		const cryptoObj = new VirtualCrypto();
		assert.equal(Object.prototype.toString.call(cryptoObj), '[object Crypto]');

		assert.throws(
			() => cryptoObj.getRandomValues(new Uint8Array(0).buffer),
			/requires an ArrayBufferView/,
		);
		assert.throws(
			() => cryptoObj.getRandomValues(new DataView(new ArrayBuffer(8))),
			(err) => err.name === 'TypeMismatchError',
		);
		assert.throws(
			() => cryptoObj.getRandomValues(new Float32Array(4)),
			(err) => err.name === 'TypeMismatchError',
		);
		assert.throws(
			() => cryptoObj.getRandomValues(new Uint8Array(65537)),
			(err) => err.name === 'QuotaExceededError',
		);

		const backing = new Uint8Array(8);
		const view = backing.subarray(2, 6);
		const ret = cryptoObj.getRandomValues(view);
		assert.equal(ret, view);
		assert.equal(backing[0], 0);
		assert.equal(backing[1], 0);
		assert.equal(backing[6], 0);
		assert.equal(backing[7], 0);

		const uuid = cryptoObj.randomUUID();
		assert.match(
			uuid,
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
	});

	test('VirtualRTCSignalingContext registers, looks up, and unregisters peer tokens', async () => {
		const { VirtualRTCSignalingContext } = await loadModules();
		const ctx = new VirtualRTCSignalingContext();
		const peer = { id: 'pc-1' };

		assert.equal(ctx.lookup('tok'), null);
		ctx.register('tok', peer);
		assert.equal(ctx.lookup('tok'), peer);
		ctx.unregister('tok');
		assert.equal(ctx.lookup('tok'), null);
	});
});
