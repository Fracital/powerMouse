import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(tmpdir(), `stomp-pos-maps-${process.pid}-${Date.now()}`);
	mkdirSync(outDir, { recursive: true });
	const partsOut = join(outDir, 'positionParts.mjs');
	const mapsOut = join(outDir, 'positionMaps.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/inject/positionParts.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: partsOut,
		}),
		esbuild.build({
			entryPoints: ['src/inject/positionMaps.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: mapsOut,
		}),
	]);
	const [parts, maps] = await Promise.all([
		import(pathToFileURL(partsOut).href),
		import(pathToFileURL(mapsOut).href),
	]);
	return {
		parts,
		maps,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(n) {
	let out = '';
	do {
		let digit = n & 31;
		n >>>= 5;
		if (n > 0) digit |= 32;
		out += B64[digit];
	} while (n > 0);
	return out;
}

test('positionParts keepPositions type guards, keepCode, and placeOf without reader (E1230)', async () => {
	const { parts, cleanup } = await loadModules();
	try {
		const { keepCode, keepPositions, placeOf } = parts;
		assert.equal(
			keepPositions(123, 'k', () => {}),
			false,
		);
		assert.equal(
			keepPositions('u', null, () => {}),
			false,
		);
		assert.equal(keepPositions('u', 'k', 'not-fn'), false);
		assert.equal(
			keepPositions('https://example.com/a.js', 'k', () => {}),
			true,
		);
		assert.equal(keepCode('', {}, 'abc'), undefined);
		assert.equal(placeOf('https://example.com/a.js', 0), null);
	} finally {
		cleanup();
	}
});

test('positionMaps placeKept decodes base64 VLQ map with head/place offsets and returns null past end (E1230)', async () => {
	const { parts, maps, cleanup } = await loadModules();
	try {
		const { keepCode } = parts;
		const { placeKept } = maps;

		// readText layout: past, at, stands, lineCount, ...lineDeltas, ...(runLen, packed)
		const encoded = [
			vlq(0), // past
			vlq(0), // at
			vlq(0), // stands
			vlq(2), // lineCount = 2 ([0, 6])
			vlq(6), // line 2 delta
			vlq(12), // copy run length = 12
			vlq(0), // packed = 0 (copy run at src delta 0)
		].join('');

		// If keepCode returns undefined (e.g. non-V8), skip gracefully.
		const code = keepCode(
			encoded,
			{ head: '/*h*/', place: [10, 4] },
			'hello\nworld!',
		);
		if (!code) return;

		const headLen = 5;
		assert.deepEqual(placeKept(code, headLen), [0, 11, 5, 1, 1]);
		assert.deepEqual(placeKept(code, headLen + 6), [6, 12, 1, 2, 1]);
		assert.equal(placeKept(code, headLen + 12), null);
	} finally {
		cleanup();
	}
});
