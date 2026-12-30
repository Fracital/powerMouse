import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-vad-class-dtmf-entry.mjs`;
const bundle = `${outDir}rtc-vad-class-dtmf.mjs`;

writeFileSync(
	entry,
	`export { Vad } from ${JSON.stringify(`${root}src/rtc/vad.ts`)};
export { ToneSender } from ${JSON.stringify(`${root}src/rtc/dtmf.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const { Vad, ToneSender } = await import(pathToFileURL(bundle).href);

test('Vad validates modes, classifies silence as 0, and resets state cleanly', () => {
	assert.throws(() => new Vad(-1), RangeError);
	assert.throws(() => new Vad(4), RangeError);
	assert.throws(() => new Vad(1.5), RangeError);

	for (const mode of [0, 1, 2, 3]) {
		const vad = new Vad(mode);
		const silence = new Int16Array(160); // 20 ms at 8 kHz
		assert.equal(vad.process(silence, 8000), 0);
	}

	const vad = new Vad(0);
	const silence16k = new Int16Array(320); // 20 ms at 16 kHz
	assert.equal(vad.process(silence16k, 16000), 0);

	const tone = new Int16Array(160);
	for (let i = 0; i < tone.length; i++) {
		tone[i] = Math.round(12000 * Math.sin((2 * Math.PI * 500 * i) / 8000));
	}
	const result = vad.process(tone, 8000);
	assert.equal(result === 0 || result === 1, true);

	vad.reset();
	assert.equal(vad.frameCounter, 0);
	assert.equal(vad.overHang, 0);
});

test('ToneSender splits events longer than MAX_UNITS and enforces pause between queued tones', () => {
	const sender = new ToneSender();
	sender.add(1, 10000);
	sender.add(2, 40);

	// First call starts the event at time=0 (duration=0 -> empty packet list).
	assert.deepEqual(sender.frame(0, 8000, 1000), []);

	// Advance past 65535 units (8000 Hz) to trigger segment splitting.
	const split = sender.frame(70000, 8000, 1000);
	assert.ok(split && split.length === 2);
	assert.equal(split[0].payload[0], 1);
	assert.equal(split[1].payload[0], 1);

	// End first tone.
	const end = sender.frame(100000, 8000, 2000);
	assert.ok(end && end.length === 3);
	assert.equal(end[0].payload[1] & 0x80, 0x80);

	// Within pause window (now - endedAt <= PAUSE_MS), second tone does not start yet.
	assert.equal(sender.frame(100160, 8000, 2010), null);

	// After pause window, second tone starts cleanly.
	assert.deepEqual(sender.frame(100800, 8000, 3000), []);
});
