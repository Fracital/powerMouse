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

test('VirtualPeriodicWave and VirtualAudioNode read option dictionary getters only once', async () => {
	const { VirtualOfflineAudioContext, VirtualPeriodicWave, VirtualGainNode } =
		await loadModule();
	const ctx = new VirtualOfflineAudioContext(2, 128, 48000);

	const makeCounter = (values) => {
		const counts = {};
		const obj = {};
		for (const [k, v] of Object.entries(values)) {
			counts[k] = 0;
			Object.defineProperty(obj, k, {
				enumerable: true,
				get() {
					counts[k]++;
					return v;
				},
			});
		}
		return { obj, counts };
	};

	const waveOpts = makeCounter({
		real: [0, 1],
		imag: [0, 0.5],
	});
	const wave = new VirtualPeriodicWave(ctx, waveOpts.obj);
	assert.equal(waveOpts.counts.real, 1);
	assert.equal(waveOpts.counts.imag, 1);
	assert.equal(wave._real.length, 2);
	assert.equal(wave._imag.length, 2);

	const nodeOpts = makeCounter({
		channelCount: 4,
		channelCountMode: 'explicit',
		channelInterpretation: 'discrete',
	});
	const node = new VirtualGainNode(ctx, nodeOpts.obj);
	assert.equal(nodeOpts.counts.channelCount, 1);
	assert.equal(nodeOpts.counts.channelCountMode, 1);
	assert.equal(nodeOpts.counts.channelInterpretation, 1);
	assert.equal(node.channelCount, 4);
	assert.equal(node.channelCountMode, 'explicit');
	assert.equal(node.channelInterpretation, 'discrete');
});
