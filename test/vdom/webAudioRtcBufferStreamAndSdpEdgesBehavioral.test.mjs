import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualAudioBuffer,
				VirtualMediaStream,
				VirtualMediaStreamTrack,
				VirtualRTCSessionDescription,
				VirtualRTCIceCandidate,
			} from './src/realm/mdnWebAudioRtc.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const {
	VirtualAudioBuffer,
	VirtualMediaStream,
	VirtualMediaStreamTrack,
	VirtualRTCSessionDescription,
	VirtualRTCIceCandidate,
} = mod;

describe('src/realm/mdnWebAudioRtc.ts AudioBuffer, MediaStream, and RTC value objects', () => {
	test('VirtualAudioBuffer validates dimensions and copies channel data', () => {
		const buf = new VirtualAudioBuffer({
			numberOfChannels: 2,
			length: 4,
			sampleRate: 48000,
		});
		assert.equal(buf.numberOfChannels, 2);
		assert.equal(buf.length, 4);
		assert.equal(buf.sampleRate, 48000);
		assert.equal(buf.duration, 4 / 48000);

		const ch0 = buf.getChannelData(0);
		ch0.set([0.25, 0.5, -0.5, 1.0]);
		const dest = new Float32Array(2);
		buf.copyFromChannel(dest, 0, 1);
		assert.deepEqual(Array.from(dest), [0.5, -0.5]);

		buf.copyToChannel(new Float32Array([0.75, -0.25]), 1, 2);
		assert.deepEqual(Array.from(buf.getChannelData(1)), [0, 0, 0.75, -0.25]);
		assert.throws(() => buf.getChannelData(2));
	});

	test('VirtualMediaStream manages tracks and RTCSessionDescription/RTCIceCandidate serialize toJSON', () => {
		const stream = new VirtualMediaStream();
		assert.equal(stream.active, false);
		const audioTrack = new VirtualMediaStreamTrack('audio', 'mic');
		stream.addTrack(audioTrack);
		assert.equal(stream.getTracks().length, 1);
		assert.equal(stream.getAudioTracks().length, 1);
		assert.equal(stream.getVideoTracks().length, 0);
		assert.equal(stream.getTrackById(audioTrack.id), audioTrack);

		// Duplicate addTrack is a no-op.
		stream.addTrack(audioTrack);
		assert.equal(stream.getTracks().length, 1);

		stream.removeTrack(audioTrack);
		assert.equal(stream.getTracks().length, 0);
		assert.equal(stream.getTrackById(audioTrack.id), null);

		const sdp = new VirtualRTCSessionDescription({
			type: 'offer',
			sdp: 'v=0\r\n',
		});
		assert.deepEqual(sdp.toJSON(), { type: 'offer', sdp: 'v=0\r\n' });

		const cand = new VirtualRTCIceCandidate({
			candidate: 'candidate:1 1 UDP 2122252543 127.0.0.1 50000 typ host',
			sdpMid: '0',
			sdpMLineIndex: 0,
		});
		const json = cand.toJSON();
		assert.equal(json.sdpMid, '0');
		assert.equal(json.sdpMLineIndex, 0);
		assert.match(json.candidate, /^candidate:1/);
	});
});
