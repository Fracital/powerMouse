import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-downsampler-rejects-entry.mjs`;
const bundle = `${outDir}rtc-downsampler-rejects.mjs`;

writeFileSync(
	entry,
	`export { Downsampler } from ${JSON.stringify(`${root}src/rtc/g711.ts`)};
export { parseSdp, rejects } from ${JSON.stringify(`${root}src/rtc/sdp.ts`)};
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

const { Downsampler, parseSdp, rejects } = await import(
	pathToFileURL(bundle).href
);

test('Downsampler handles empty input, integer and fractional ratios, and preserves DC', () => {
	const d6 = new Downsampler(48000, 8000);
	assert.equal(d6.push(new Float32Array(0)).length, 0);

	// 48 samples of 0.5 at 48 kHz -> 8 samples of 0.5 at 8 kHz.
	const dc = new Float32Array(48).fill(0.5);
	const out6 = d6.push(dc);
	assert.equal(out6.length, 8);
	for (let i = 0; i < out6.length; i++) {
		assert.ok(Math.abs(out6[i] - 0.5) < 1e-6);
	}

	// Fractional ratio: 44100 -> 8000 (step = 5.5125).
	const df = new Downsampler(44100, 8000);
	const outF = df.push(new Float32Array(441).fill(-0.25));
	assert.ok(outF.length >= 79 && outF.length <= 80);
	for (let i = 0; i < outF.length; i++) {
		assert.equal(Number.isFinite(outF[i]), true);
		assert.ok(Math.abs(outF[i] + 0.25) < 1e-6);
	}
});

test('rejects returns false when no prefs given or codec matches, true when disjoint', () => {
	const sdp = [
		'v=0',
		'm=audio 9 UDP/TLS/RTP/SAVPF 111 0',
		'a=rtpmap:111 opus/48000/2',
		'a=rtpmap:0 PCMU/8000',
	].join('\r\n');
	const media = parseSdp(sdp).medias[0];
	assert.ok(media);

	assert.equal(rejects(media, undefined, undefined), false);
	assert.equal(rejects(media, undefined, []), false);
	assert.equal(
		rejects(media, undefined, [
			{ mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
		]),
		false,
	);
	assert.equal(
		rejects(media, undefined, [{ mimeType: 'audio/PCMA', clockRate: 8000 }]),
		true,
	);
});
