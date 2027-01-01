import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

function makeSpeechLikeFrame(samples, rate, amp) {
	const frame = new Int16Array(samples);
	for (let i = 0; i < samples; i++) {
		const t = i / rate;
		const sig =
			0.55 * Math.sin(2 * Math.PI * 300 * t) +
			0.3 * Math.sin(2 * Math.PI * 950 * t) +
			0.15 * Math.sin(2 * Math.PI * 1900 * t);
		frame[i] = Math.round(sig * amp);
	}
	return frame;
}

test('Vad distinguishes silence from speech frames at 8 and 16 kHz and resets cleanly', async () => {
	const { Vad } = await loadModule('src/rtc/vad.ts');

	assert.throws(() => new Vad(-1), RangeError);
	assert.throws(() => new Vad(4), RangeError);

	const vad = new Vad(0);
	assert.throws(() => vad.process(new Int16Array(100), 8000), RangeError);
	assert.throws(() => vad.process(new Int16Array(160), 48000), RangeError);

	const silence160 = new Int16Array(160);
	const speech160 = makeSpeechLikeFrame(160, 8000, 12000);

	assert.equal(vad.process(silence160, 8000), 0);
	assert.equal(vad.process(speech160, 8000), 1);

	vad.reset();
	assert.equal(vad.vad, 1);
	assert.equal(vad.frameCounter, 0);
	assert.equal(vad.overHang, 0);
	assert.equal(vad.numOfSpeech, 0);

	const silence320 = new Int16Array(320);
	const speech320 = makeSpeechLikeFrame(320, 16000, 12000);
	assert.equal(vad.process(silence320, 16000), 0);
	assert.equal(vad.process(speech320, 16000), 1);
});

test('G722Encoder and G722Decoder roundtrip 20ms 16kHz frames, odd chunks, and reset', async () => {
	const { G722Encoder, G722Decoder, g722Encode, g722Decode } =
		await loadModule('src/rtc/g722.ts');

	const pcm = makeSpeechLikeFrame(320, 16000, 10000);
	const enc = new G722Encoder();
	const dec = new G722Decoder();

	const bytes = enc.encode(pcm);
	assert.equal(bytes.length, 160);
	const decoded = dec.decode(bytes);
	assert.equal(decoded.length, 320);

	// Verify encoder buffers an odd trailing sample identically across calls.
	const encSplit = new G722Encoder();
	const part1 = encSplit.encode(pcm.subarray(0, 101));
	const empty = encSplit.encode(new Int16Array(0));
	const part2 = encSplit.encode(pcm.subarray(101));
	assert.equal(part1.length, 50);
	assert.equal(empty.length, 0);
	assert.equal(part2.length, 110);
	const joined = new Uint8Array(part1.length + part2.length);
	joined.set(part1, 0);
	joined.set(part2, part1.length);
	assert.deepEqual(joined, bytes);

	// After reset, encoding and decoding produce identical output.
	enc.reset();
	dec.reset();
	assert.deepEqual(enc.encode(pcm), bytes);
	assert.deepEqual(dec.decode(bytes), decoded);

	// Verify Float32Array wrappers return finite samples in [-1, 1] with strong energy.
	const f32 = new Float32Array(320);
	for (let i = 0; i < f32.length; i++) f32[i] = pcm[i] / 32768;
	enc.reset();
	dec.reset();
	const f32Bytes = g722Encode(enc, f32);
	const f32Out = g722Decode(dec, f32Bytes);
	assert.equal(f32Bytes.length, 160);
	assert.equal(f32Out.length, 320);
	let energy = 0;
	for (let i = 0; i < f32Out.length; i++) {
		assert.ok(Number.isFinite(f32Out[i]));
		assert.ok(f32Out[i] >= -1 && f32Out[i] <= 1);
		energy += f32Out[i] * f32Out[i];
	}
	assert.ok(energy > 0.5, `expected nonzero decoded energy, got ${energy}`);
});
