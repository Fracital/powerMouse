import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-rtc-g711-dtmf-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const entry = join(outDir, 'entry.ts');
	const outFile = join(outDir, 'bundle.mjs');
	writeFileSync(
		entry,
		[
			`export { ulawEncode, ulawDecode, alawEncode, alawDecode, g711Encode, g711Decode, Downsampler } from ${JSON.stringify(join(process.cwd(), 'src/rtc/g711.ts'))};`,
			`export { eventPayload, ToneSender, TONES } from ${JSON.stringify(join(process.cwd(), 'src/rtc/dtmf.ts'))};`,
		].join('\n'),
	);
	await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('G.711 mu-law/A-law stay within quantization bounds and Downsampler averages exact blocks (E1013)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const {
			ulawEncode,
			ulawDecode,
			alawEncode,
			alawDecode,
			g711Encode,
			g711Decode,
			Downsampler,
		} = mod;

		for (const sample of [-32000, -8000, -500, 0, 500, 8000, 32000]) {
			const uErr = Math.abs(ulawDecode(ulawEncode(sample)) - sample);
			const aErr = Math.abs(alawDecode(alawEncode(sample)) - sample);
			const bound = Math.max(128, Math.abs(sample) * 0.08);
			assert.ok(uErr <= bound, `ulaw error ${uErr} for ${sample}`);
			assert.ok(aErr <= bound, `alaw error ${aErr} for ${sample}`);
		}

		const pcm = new Float32Array([-0.5, 0, 0.5, 0.25]);
		const uDecoded = g711Decode('PCMU', g711Encode('PCMU', pcm));
		const aDecoded = g711Decode('PCMA', g711Encode('PCMA', pcm));
		assert.equal(uDecoded.length, pcm.length);
		assert.equal(aDecoded.length, pcm.length);

		const ds = new Downsampler(48000, 8000);
		const input = new Float32Array(48);
		for (let i = 0; i < input.length; i++) input[i] = Math.floor(i / 6);
		const out = ds.push(input);
		assert.deepEqual([...out], [0, 1, 2, 3, 4, 5, 6, 7]);
	} finally {
		cleanup();
	}
});

test('DTMF eventPayload picks lowest clock and ToneSender emits marker plus 3 end repeats (E1013)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { eventPayload, ToneSender, TONES } = mod;
		assert.equal(TONES, '0123456789*#ABCD');

		const picked = eventPayload([
			{ name: 'opus', clock: 48000, pt: 111 },
			{ name: 'telephone-event', clock: 48000, pt: 126 },
			{ name: 'TELEPHONE-EVENT', clock: 8000, pt: 101 },
		]);
		assert.equal(picked.clock, 8000);
		assert.equal(picked.pt, 101);
		assert.equal(eventPayload([{ name: 'opus', clock: 48000 }]), null);

		const sender = new ToneSender();
		assert.equal(sender.frame(0, 8000, 0), null);

		sender.add(5, 40); // 40ms @ 8kHz = 320 units
		// First frame at start has duration 0 -> skipped
		assert.deepEqual(sender.frame(1000, 8000, 100), []);
		// Mid-tone frame emits single marker packet
		const mid = sender.frame(1160, 8000, 120);
		assert.equal(mid.length, 1);
		assert.equal(mid[0].time, 1000);
		assert.equal(mid[0].marker, true);
		assert.equal(mid[0].payload[0], 5);
		assert.equal(mid[0].payload[1] & 0x80, 0);
		// End frame emits 3 repeated packets with end bit set
		const end = sender.frame(1320, 8000, 140);
		assert.equal(end.length, 3);
		for (const pkt of end) {
			assert.equal(pkt.time, 1000);
			assert.equal(pkt.marker, false);
			assert.equal(pkt.payload[0], 5);
			assert.equal(pkt.payload[1] & 0x80, 0x80);
		}
		assert.equal(sender.frame(1480, 8000, 160), null);
	} finally {
		cleanup();
	}
});
