import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadAudioRtc() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualAudioBuffer,
				VirtualPeriodicWave,
			} from './src/realm/mdnWebAudioRtc.ts';`,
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

describe('src/realm/mdnWebAudioRtc.ts AudioBuffer and PeriodicWave behavioral', () => {
	test('VirtualAudioBuffer validates options, computes duration, and copies channel data with offsets', async () => {
		const { VirtualAudioBuffer } = await loadAudioRtc();

		assert.throws(
			() =>
				new VirtualAudioBuffer({
					numberOfChannels: 0,
					length: 8,
					sampleRate: 48000,
				}),
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(
			() =>
				new VirtualAudioBuffer({
					numberOfChannels: 1,
					length: 0,
					sampleRate: 48000,
				}),
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(
			() =>
				new VirtualAudioBuffer({
					numberOfChannels: 1,
					length: 8,
					sampleRate: 1000,
				}),
			(err) => err.name === 'NotSupportedError',
		);

		const buf = new VirtualAudioBuffer(
			{ numberOfChannels: 2, length: 4800, sampleRate: 48000 },
			77,
			true,
		);
		assert.equal(buf._audioBufferId, 77);
		assert.equal(buf._hostDecoded, true);
		assert.equal(buf.duration, 0.1);
		assert.throws(
			() => buf.getChannelData(2),
			(err) => err.name === 'IndexSizeError',
		);

		const src = new Float32Array([0.25, 0.5, 0.75, 1]);
		buf.copyToChannel(src, 1, 2);
		const dst = new Float32Array(3);
		buf.copyFromChannel(dst, 1, 3);
		assert.deepEqual([...dst], [0.5, 0.75, 1]);
		assert.equal(buf.getChannelData(1)[0], 0);
	});

	test('VirtualPeriodicWave applies defaults, copies typed arrays, and rejects mismatched lengths', async () => {
		const { VirtualPeriodicWave } = await loadAudioRtc();

		const def = new VirtualPeriodicWave({});
		assert.deepEqual([...def._real], [0, 0]);
		assert.deepEqual([...def._imag], [0, 1]);
		assert.equal(def._disableNormalization, false);

		const custom = new VirtualPeriodicWave(
			{},
			{ real: [0, 0.5, 0], imag: [0, 0, 1], disableNormalization: true },
		);
		assert.deepEqual([...custom._real], [0, 0.5, 0]);
		assert.deepEqual([...custom._imag], [0, 0, 1]);
		assert.equal(custom._disableNormalization, true);

		assert.throws(
			() => new VirtualPeriodicWave({}, { real: [0], imag: [0] }),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => new VirtualPeriodicWave({}, { real: [0, 1], imag: [0, 1, 2] }),
			(err) => err.name === 'IndexSizeError',
		);
	});
});
