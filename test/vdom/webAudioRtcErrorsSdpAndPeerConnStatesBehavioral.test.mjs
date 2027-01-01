import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadWebAudioRtc() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualAudioContext,
					VirtualOfflineAudioContext,
					VirtualAudioBuffer,
					VirtualRTCSessionDescription,
					VirtualRTCIceCandidate,
					VirtualRTCPeerConnection,
				} from './src/realm/mdnWebAudioRtc.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('AudioContext, AudioBuffer, and OfflineAudioContext enforce spec bounds and close state', async () => {
	const {
		VirtualAudioContext,
		VirtualOfflineAudioContext,
		VirtualAudioBuffer,
	} = await loadWebAudioRtc();

	const ctx = new VirtualAudioContext();
	assert.throws(() => ctx.createBuffer(0, 128, 48000), {
		name: 'NotSupportedError',
	});
	assert.throws(() => ctx.createBuffer(1, 0, 48000), {
		name: 'NotSupportedError',
	});
	assert.throws(() => ctx.createBuffer(1, 128, 1000), {
		name: 'NotSupportedError',
	});

	const buf = new VirtualAudioBuffer({
		numberOfChannels: 2,
		length: 100,
		sampleRate: 44100,
	});
	assert.equal(buf.duration, 100 / 44100);
	assert.throws(() => buf.getChannelData(2), { name: 'IndexSizeError' });
	const src = new Float32Array([1, 2, 3]);
	buf.copyToChannel(src, 0, 5);
	const dst = new Float32Array(3);
	buf.copyFromChannel(dst, 0, 5);
	assert.deepEqual(Array.from(dst), [1, 2, 3]);
	assert.throws(() => buf.copyToChannel(src, 5, 0), { name: 'IndexSizeError' });

	assert.throws(() => new VirtualOfflineAudioContext(0, 100, 44100), {
		name: 'NotSupportedError',
	});

	await ctx.close();
	assert.equal(ctx.state, 'closed');
	await ctx.close();
	assert.equal(ctx.state, 'closed');
});

test('RTCSessionDescription, RTCIceCandidate, and RTCPeerConnection handle null init, toJSON, and close', async () => {
	const {
		VirtualRTCSessionDescription,
		VirtualRTCIceCandidate,
		VirtualRTCPeerConnection,
	} = await loadWebAudioRtc();

	assert.throws(() => new VirtualRTCSessionDescription(null), TypeError);
	const sdp = new VirtualRTCSessionDescription({
		type: 'offer',
		sdp: 'v=0\r\n',
	});
	assert.deepEqual(sdp.toJSON(), { type: 'offer', sdp: 'v=0\r\n' });

	const emptyCand = new VirtualRTCIceCandidate(null);
	assert.equal(emptyCand.candidate, '');
	const cand = new VirtualRTCIceCandidate({
		candidate: 'candidate:1 1 UDP 123 127.0.0.1 9000 typ host',
		sdpMid: '0',
		sdpMLineIndex: 0,
	});
	const candJson = cand.toJSON();
	assert.equal(candJson.sdpMid, '0');
	assert.equal(candJson.sdpMLineIndex, 0);

	const pc = new VirtualRTCPeerConnection();
	assert.equal(pc.connectionState, 'new');
	assert.equal(pc.signalingState, 'stable');
	assert.equal(pc.iceConnectionState, 'new');
	pc.close();
	assert.equal(pc.connectionState, 'closed');
	assert.equal(pc.signalingState, 'closed');
	assert.equal(pc.iceConnectionState, 'closed');
});
