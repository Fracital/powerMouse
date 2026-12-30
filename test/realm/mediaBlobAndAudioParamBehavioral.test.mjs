import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadAudioRtc() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualMediaBlob,
				VirtualBlobEvent,
				VirtualAudioParam,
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

describe('src/realm/mdnWebAudioRtc.ts MediaBlob, BlobEvent, and AudioParam behavioral', () => {
	test('VirtualMediaBlob and VirtualBlobEvent merge parts, slice, copy bytes, and record timecode', async () => {
		const { VirtualMediaBlob, VirtualBlobEvent } = await loadAudioRtc();

		const blob = new VirtualMediaBlob(
			['hello ', new Uint8Array([119, 111, 114, 108, 100])],
			'AUDIO/WEBM',
		);
		assert.equal(blob.type, 'audio/webm');
		assert.equal(blob.size, 11);
		assert.equal(await blob.text(), 'hello world');
		assert.equal((await blob.arrayBuffer()).byteLength, 11);

		const copy = await blob.bytes();
		copy[0] = 0x58;
		assert.equal(await blob.text(), 'hello world');

		const slice = blob.slice(-5, 11, 'text/plain');
		assert.equal(slice.type, 'text/plain');
		assert.equal(await slice.text(), 'world');

		const ev = new VirtualBlobEvent('dataavailable', {
			data: slice,
			timecode: 1234,
		});
		assert.equal(ev.type, 'dataavailable');
		assert.equal(ev.data, slice);
		assert.equal(ev.timecode, 1234);
	});

	test('VirtualAudioParam clamps values, validates automationRate, notifies mutations, and evaluates ramps', async () => {
		const { VirtualAudioParam } = await loadAudioRtc();
		const mutations = [];
		const param = new VirtualAudioParam(0.5, 0, 1, 'a-rate', (info) => {
			mutations.push(info);
		});

		assert.equal(param.value, 0.5);
		param.value = 5;
		assert.equal(param.value, 1);
		param.value = -2;
		assert.equal(param.value, 0);
		param.value = NaN;
		assert.equal(param.value, 0);

		assert.throws(() => {
			param.automationRate = 'bad-rate';
		}, /Invalid automationRate/);
		param.automationRate = 'k-rate';
		assert.equal(param.automationRate, 'k-rate');

		param.setValueAtTime(0, 0);
		param.linearRampToValueAtTime(1, 2);
		assert.equal(param._getValueAtTime(0), 0);
		assert.equal(param._getValueAtTime(1), 0.5);
		assert.equal(param._getValueAtTime(2), 1);

		param.cancelScheduledValues(1);
		assert.equal(param._getValueAtTime(2), 0);
		assert.equal(mutations.length >= 4, true);
	});
});
