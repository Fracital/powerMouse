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

test('VirtualAnalyserNode, RTCSessionDescription, and RTCIceCandidate single-read and validate init options', async () => {
	const {
		VirtualOfflineAudioContext,
		VirtualAnalyserNode,
		VirtualRTCSessionDescription,
		VirtualRTCIceCandidate,
	} = await loadModule();

	const ctx = new VirtualOfflineAudioContext(1, 128, 48000);
	assert.throws(
		() =>
			new VirtualAnalyserNode(ctx, {
				minDecibels: Number.NaN,
				maxDecibels: -30,
			}),
		{ name: 'IndexSizeError' },
	);
	assert.throws(
		() =>
			new VirtualAnalyserNode(ctx, {
				minDecibels: -100,
				maxDecibels: Number.POSITIVE_INFINITY,
			}),
		{ name: 'IndexSizeError' },
	);

	let minReads = 0;
	let maxReads = 0;
	const analyser = new VirtualAnalyserNode(ctx, {
		get minDecibels() {
			minReads += 1;
			return -90;
		},
		get maxDecibels() {
			maxReads += 1;
			return -20;
		},
	});
	assert.equal(minReads, 1);
	assert.equal(maxReads, 1);
	assert.equal(analyser.minDecibels, -90);
	assert.equal(analyser.maxDecibels, -20);

	let sdpTypeReads = 0;
	let sdpReads = 0;
	const desc = new VirtualRTCSessionDescription({
		get type() {
			sdpTypeReads += 1;
			return 'offer';
		},
		get sdp() {
			sdpReads += 1;
			return 'v=0';
		},
	});
	assert.equal(sdpTypeReads, 1);
	assert.equal(sdpReads, 1);
	assert.equal(desc.type, 'offer');
	assert.equal(desc.sdp, 'v=0');

	let candReads = 0;
	let midReads = 0;
	let mLineReads = 0;
	const cand = new VirtualRTCIceCandidate({
		get candidate() {
			candReads += 1;
			return 'candidate:1';
		},
		get sdpMid() {
			midReads += 1;
			return '0';
		},
		get sdpMLineIndex() {
			mLineReads += 1;
			return 0;
		},
	});
	assert.equal(candReads, 1);
	assert.equal(midReads, 1);
	assert.equal(mLineReads, 1);
	assert.equal(cand.candidate, 'candidate:1');
	assert.equal(cand.sdpMid, '0');
	assert.equal(cand.sdpMLineIndex, 0);
});
