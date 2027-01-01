import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

test('src/rtc/audio.ts replaces channel Array.from sites with mono/stereo fast paths', () => {
	const src = readFileSync(path.join(root, 'src/rtc/audio.ts'), 'utf8');
	assert.doesNotMatch(src, /Array\.from\(\s*\{\s*length:\s*channels\b/);
	assert.doesNotMatch(src, /Array\.from\(\s*\{\s*length:\s*this\.#stereo\b/);
	assert.match(src, /function splitPlanes\(/);

	const built = esbuild.buildSync({
		entryPoints: [path.join(root, 'src/rtc/audio.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', built.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	assert.equal(typeof mod.exports.AudioReceiver, 'function');
});

test('splitPlanes logic matches Array.from for 0, 1, 2, and N channels', () => {
	const src = readFileSync(path.join(root, 'src/rtc/audio.ts'), 'utf8');
	const match = src.match(/function splitPlanes\([\s\S]*?\n\}/);
	assert.ok(match, 'splitPlanes helper should exist');
	const js = esbuild.transformSync(match[0], { loader: 'ts' }).code;
	const splitPlanes = new Function(`${js}; return splitPlanes;`)();

	const frames = 8;
	for (const channels of [0, 1, 2, 3, 4]) {
		const data = new Float32Array(frames * channels);
		for (let i = 0; i < data.length; i++) data[i] = i + 0.5;
		const got = splitPlanes(data, frames, channels);
		const expected = Array.from({ length: channels }, (_, ch) =>
			data.subarray(ch * frames, (ch + 1) * frames),
		);
		assert.equal(got.length, expected.length);
		for (let ch = 0; ch < channels; ch++) {
			assert.deepEqual(Array.from(got[ch]), Array.from(expected[ch]));
			assert.equal(got[ch].byteOffset, expected[ch].byteOffset);
			assert.equal(got[ch].length, expected[ch].length);
		}
	}
});
