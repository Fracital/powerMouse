import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadPlanes() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-rtc-planes-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`export { planes } from ${JSON.stringify(join(rootDir, 'src/rtc/audio.ts'))};\n`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
		});
		return (await import(pathToFileURL(out).href)).planes;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function makeAudioData(channelArrays) {
	const frames = channelArrays[0].length;
	return {
		numberOfFrames: frames,
		numberOfChannels: channelArrays.length,
		copyTo(dest, opts) {
			dest.set(channelArrays[opts.planeIndex]);
		},
	};
}

test('planes downmixes multi-channel to mono accurately with distinct output buffers', async () => {
	const planes = await loadPlanes();

	const first = planes(
		makeAudioData([
			new Float32Array([1, 2, 3, 4]),
			new Float32Array([3, 4, 5, 6]),
		]),
		1,
	);
	const second = planes(
		makeAudioData([
			new Float32Array([0, 3, 6]),
			new Float32Array([3, 6, 9]),
			new Float32Array([6, 9, 12]),
		]),
		1,
	);
	assert.deepEqual([...first], [2, 3, 4, 5]);
	assert.deepEqual([...second], [3, 6, 9]);
	assert.notEqual(first.buffer, second.buffer);

	// stereo copy duplicates mono source and keeps both planes for stereo
	const monoToStereo = planes(
		makeAudioData([new Float32Array([0.25, -0.5])]),
		2,
	);
	assert.deepEqual([...monoToStereo], [0.25, -0.5, 0.25, -0.5]);

	const stereo = planes(
		makeAudioData([new Float32Array([0.1, 0.2]), new Float32Array([0.3, 0.4])]),
		2,
	);
	assert.ok(Math.abs(stereo[0] - 0.1) < 1e-6);
	assert.ok(Math.abs(stereo[1] - 0.2) < 1e-6);
	assert.ok(Math.abs(stereo[2] - 0.3) < 1e-6);
	assert.ok(Math.abs(stereo[3] - 0.4) < 1e-6);
});
