import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualAudioParam rejects non-finite values and VirtualAudioBuffer guards channel/offset', async () => {
	const { VirtualAudioParam, VirtualAudioBuffer } = await loadModule();

	// VirtualAudioParam non-finite value/target guards
	const param = new VirtualAudioParam(1);
	assert.throws(() => param.setValueAtTime(Number.NaN, 0), TypeError);
	assert.throws(
		() => param.setValueAtTime(Number.POSITIVE_INFINITY, 0),
		TypeError,
	);
	assert.throws(() => param.linearRampToValueAtTime(Number.NaN, 1), TypeError);
	assert.throws(
		() => param.linearRampToValueAtTime(Number.NEGATIVE_INFINITY, 1),
		TypeError,
	);
	assert.throws(() => param.setTargetAtTime(Number.NaN, 0, 0.1), TypeError);
	assert.throws(
		() => param.setTargetAtTime(Number.POSITIVE_INFINITY, 0, 0.1),
		TypeError,
	);

	// Valid calls still succeed
	param.setValueAtTime(2, 0);
	param.linearRampToValueAtTime(4, 1);
	param.setTargetAtTime(0, 1, 0.5);
	assert.equal(param.value, 1);

	// VirtualAudioBuffer getChannelData rejects NaN/Infinity/float
	const buf = new VirtualAudioBuffer({
		numberOfChannels: 2,
		length: 4,
		sampleRate: 48000,
	});
	for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0.5, -1, 2]) {
		assert.throws(() => buf.getChannelData(bad), { name: 'IndexSizeError' });
	}

	// copyToChannel / copyFromChannel normalize non-finite bufferOffset to 0
	const src = new Float32Array([10, 20, 30, 40]);
	buf.copyToChannel(src, 0, Number.NaN);
	assert.deepEqual(Array.from(buf.getChannelData(0)), [10, 20, 30, 40]);

	const dst = new Float32Array(4);
	buf.copyFromChannel(dst, 0, Number.POSITIVE_INFINITY);
	assert.deepEqual(Array.from(dst), [10, 20, 30, 40]);
});
