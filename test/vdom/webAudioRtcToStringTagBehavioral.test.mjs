import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualAudioBuffer,
				VirtualOfflineAudioContext,
				VirtualMediaStream,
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
	VirtualOfflineAudioContext,
	VirtualMediaStream,
	VirtualRTCSessionDescription,
	VirtualRTCIceCandidate,
} = mod;

describe('src/realm/mdnWebAudioRtc.ts WebIDL Symbol.toStringTag', () => {
	test('exposes exact spec tags for AudioBuffer, OfflineAudioContext, MediaStream, RTCSessionDescription, and RTCIceCandidate', () => {
		const cases = [
			[
				new VirtualAudioBuffer({ length: 1, sampleRate: 44100 }),
				'[object AudioBuffer]',
			],
			[
				new VirtualOfflineAudioContext(1, 1, 44100),
				'[object OfflineAudioContext]',
			],
			[new VirtualMediaStream(), '[object MediaStream]'],
			[
				new VirtualRTCSessionDescription({ type: 'offer', sdp: '' }),
				'[object RTCSessionDescription]',
			],
			[
				new VirtualRTCIceCandidate({ candidate: '' }),
				'[object RTCIceCandidate]',
			],
		];

		for (const [obj, expected] of cases) {
			assert.equal(Object.prototype.toString.call(obj), expected);
		}
	});
});
