import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-av-codec-edge-entry.mjs`;
const bundle = `${outDir}rtc-av-codec-edge.mjs`;

writeFileSync(
	entry,
	`export { levelOf, planes } from ${JSON.stringify(`${root}src/rtc/audio.ts`)};
export { colourBytes, colourSpace, videoCodec, sendable } from ${JSON.stringify(`${root}src/rtc/video.ts`)};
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

const { levelOf, planes, colourBytes, colourSpace, videoCodec, sendable } =
	await import(pathToFileURL(bundle).href);

test('levelOf rejects NaN/negative inputs and planes averages 3+ channels to mono', () => {
	assert.equal(levelOf(NaN, 10), 127);
	assert.equal(levelOf(1, -5), 127);
	assert.equal(levelOf(Infinity, Infinity), 127);
	assert.equal(levelOf(Infinity, 1), 0);
	assert.equal(levelOf(1, Infinity), 127);

	const fake3 = {
		numberOfFrames: 2,
		numberOfChannels: 3,
		copyTo(dest, opts) {
			const chans = [
				new Float32Array([0.25, 0.0]),
				new Float32Array([0.5, 0.75]),
				new Float32Array([0.75, 0.25]),
			];
			dest.set(chans[opts.planeIndex]);
		},
	};
	const mono = planes(fake3, 1);
	assert.equal(mono.length, 2);
	assert.ok(Math.abs(mono[0] - 0.5) < 1e-6);
	assert.ok(Math.abs(mono[1] - 1 / 3) < 1e-6);

	const stereo = planes(fake3, 2);
	assert.deepEqual([...stereo], [0.25, 0.0, 0.5, 0.75]);
});

test('videoCodec and colourBytes/colourSpace handle H264, H265/HEVC, VP9, and unstated fullRange', () => {
	assert.equal(videoCodec({ name: 'H264', parameters: {} }), 'avc1.42001f');
	assert.equal(
		videoCodec({ name: 'H264', parameters: { 'profile-level-id': 'bad' } }),
		null,
	);
	assert.equal(
		videoCodec({
			name: 'H265',
			parameters: { 'profile-id': '2', 'level-id': '120', 'tier-flag': '1' },
		}),
		'hvc1.2.6.H120.B0',
	);
	assert.equal(
		videoCodec({ name: 'HEVC', parameters: { 'profile-id': 'nope' } }),
		'hvc1.1.6.L93.B0',
	);
	assert.equal(videoCodec({ name: 'VP9', parameters: {} }), 'vp09.00.10.08');
	assert.equal(videoCodec({ name: 'AV1', parameters: {} }), 'av01.0.05M.08');
	assert.equal(videoCodec({ name: 'UNKNOWN', parameters: {} }), null);
	assert.equal(sendable({ name: 'VP8', parameters: {} }), true);
	assert.equal(sendable({ name: 'UNKNOWN', parameters: {} }), false);

	const unstatedRange = {
		primaries: 'bt2020',
		transfer: 'pq',
		matrix: 'bt2020-ncl',
	};
	const encoded = colourBytes(unstatedRange);
	assert.deepEqual(colourSpace(encoded), {
		...unstatedRange,
		fullRange: null,
	});
});
