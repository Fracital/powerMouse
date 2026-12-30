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

test('Audio and RTC constructors read option dictionary getters only once', async () => {
	const {
		VirtualOfflineAudioContext,
		VirtualGainNode,
		VirtualStereoPannerNode,
		VirtualPannerNode,
		VirtualBiquadFilterNode,
		VirtualRTCTrackEvent,
		VirtualMediaStream,
		VirtualMediaRecorder,
	} = await loadModule();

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

	const gainOpts = makeCounter({ gain: 0.5 });
	const gainNode = new VirtualGainNode(ctx, gainOpts.obj);
	assert.equal(gainOpts.counts.gain, 1);
	assert.equal(gainNode.gain.value, 0.5);

	const stereoOpts = makeCounter({ pan: -0.25 });
	const stereoNode = new VirtualStereoPannerNode(ctx, stereoOpts.obj);
	assert.equal(stereoOpts.counts.pan, 1);
	assert.equal(stereoNode.pan.value, -0.25);

	const pannerOpts = makeCounter({
		panningModel: 'HRTF',
		distanceModel: 'linear',
		refDistance: 2,
		maxDistance: 50,
		rolloffFactor: 1.5,
		coneInnerAngle: 90,
		coneOuterAngle: 180,
		coneOuterGain: 0.2,
	});
	const pannerNode = new VirtualPannerNode(ctx, pannerOpts.obj);
	for (const k of Object.keys(pannerOpts.counts)) {
		assert.equal(pannerOpts.counts[k], 1, `expected ${k} read once`);
	}
	assert.equal(pannerNode.panningModel, 'HRTF');
	assert.equal(pannerNode.distanceModel, 'linear');

	const biquadOpts = makeCounter({ type: 'highpass' });
	const biquadNode = new VirtualBiquadFilterNode(ctx, biquadOpts.obj);
	assert.equal(biquadOpts.counts.type, 1);
	assert.equal(biquadNode.type, 'highpass');

	const stream = new VirtualMediaStream();
	const trackEvOpts = makeCounter({
		receiver: {},
		track: { kind: 'audio' },
		streams: [stream],
	});
	const trackEv = new VirtualRTCTrackEvent('track', trackEvOpts.obj);
	assert.equal(trackEvOpts.counts.streams, 1);
	assert.equal(trackEv.streams.length, 1);

	const recOpts = makeCounter({
		audioBitsPerSecond: undefined,
		videoBitsPerSecond: undefined,
		bitsPerSecond: 64000,
	});
	const rec = new VirtualMediaRecorder(stream, recOpts.obj);
	assert.equal(recOpts.counts.bitsPerSecond, 1);
	assert.equal(rec.audioBitsPerSecond, 64000);
	assert.equal(rec.videoBitsPerSecond, 64000);
});
