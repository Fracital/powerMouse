import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const entry = path.resolve('src/realm/mdnWebAudioRtc.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnWebAudioRtc.ts WebIDL Symbol.toStringTag coverage', () => {
	it('defines exact WebIDL Symbol.toStringTag on all 39 Virtual* prototypes', async () => {
		const m = await loadModule();
		const expected = [
			['VirtualAudioRtcDOMException', 'DOMException'],
			['VirtualAudioRtcEvent', 'Event'],
			['VirtualAudioRtcEventTarget', 'EventTarget'],
			['VirtualAudioParam', 'AudioParam'],
			['VirtualAudioBuffer', 'AudioBuffer'],
			['VirtualPeriodicWave', 'PeriodicWave'],
			['VirtualAudioNode', 'AudioNode'],
			['VirtualAudioDestinationNode', 'AudioDestinationNode'],
			['VirtualGainNode', 'GainNode'],
			['VirtualStereoPannerNode', 'StereoPannerNode'],
			['VirtualPannerNode', 'PannerNode'],
			['VirtualAudioScheduledSourceNode', 'AudioScheduledSourceNode'],
			['VirtualOscillatorNode', 'OscillatorNode'],
			['VirtualAudioBufferSourceNode', 'AudioBufferSourceNode'],
			['VirtualAudioProcessingEvent', 'AudioProcessingEvent'],
			['VirtualScriptProcessorNode', 'ScriptProcessorNode'],
			['VirtualAnalyserNode', 'AnalyserNode'],
			['VirtualBiquadFilterNode', 'BiquadFilterNode'],
			['VirtualOfflineAudioCompletionEvent', 'OfflineAudioCompletionEvent'],
			['VirtualBaseAudioContext', 'BaseAudioContext'],
			['VirtualAudioContext', 'AudioContext'],
			['VirtualOfflineAudioContext', 'OfflineAudioContext'],
			['VirtualMediaStreamTrack', 'MediaStreamTrack'],
			['VirtualMediaStreamTrackEvent', 'MediaStreamTrackEvent'],
			['VirtualMediaStream', 'MediaStream'],
			['VirtualRTCSessionDescription', 'RTCSessionDescription'],
			['VirtualRTCIceCandidate', 'RTCIceCandidate'],
			['VirtualRTCMessageEvent', 'MessageEvent'],
			['VirtualRTCDataChannel', 'RTCDataChannel'],
			['VirtualRTCDataChannelEvent', 'RTCDataChannelEvent'],
			['VirtualRTCPeerConnectionIceEvent', 'RTCPeerConnectionIceEvent'],
			['VirtualRTCRtpSender', 'RTCRtpSender'],
			['VirtualRTCRtpReceiver', 'RTCRtpReceiver'],
			['VirtualRTCTrackEvent', 'RTCTrackEvent'],
			['VirtualRTCSignalingContext', 'RTCSignalingContext'],
			['VirtualRTCPeerConnection', 'RTCPeerConnection'],
			['VirtualMediaBlob', 'Blob'],
			['VirtualBlobEvent', 'BlobEvent'],
			['VirtualMediaRecorder', 'MediaRecorder'],
		];

		for (const [clsName, tag] of expected) {
			const ctor = m[clsName];
			assert.equal(typeof ctor, 'function', `Missing export ${clsName}`);
			assert.equal(
				Object.prototype.toString.call(Object.create(ctor.prototype)),
				`[object ${tag}]`,
				`Wrong Symbol.toStringTag for ${clsName}`,
			);
		}
	});
});
