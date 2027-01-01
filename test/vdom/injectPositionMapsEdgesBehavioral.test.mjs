import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPositionMaps() {
	const out = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/inject/positionMaps';
				export { heldCodes } from './src/inject/positionParts';
				export { sha256Hex } from './src/sha';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeVlq(value) {
	let v = value;
	let out = '';
	do {
		let digit = v & 31;
		v = Math.floor(v / 32);
		if (v > 0) digit |= 32;
		out += B64[digit];
	} while (v > 0);
	return out;
}

function packMap({ pastDelta, at, stands, lineDeltas = [], runs = [] }) {
	let s = encodeVlq(pastDelta) + encodeVlq(at) + encodeVlq(stands);
	s += encodeVlq(lineDeltas.length ? lineDeltas.length + 1 : 0);
	for (const d of lineDeltas) s += encodeVlq(d);
	let ended = 0;
	for (const [length, src, isText] of runs) {
		const delta = src - ended;
		const zigzag = delta < 0 ? -delta * 2 - 1 : delta * 2;
		const packed = zigzag * 2 + (isText ? 1 : 0);
		s += encodeVlq(length) + encodeVlq(packed);
		ended = isText ? src : src + length;
	}
	return s;
}

test('placeKept maps head clamp, preamble, text/copy runs, line offsets, and past-end null', async () => {
	const { placeKept } = await loadPositionMaps();
	// 2 lines: line 1 starts at 0, line 2 starts at 10.
	// Preamble occupies output [4, 7) -> stands at 2.
	// Copy run of length 4 from src 0, text run of length 2 at src 10 (negative delta covered by 2nd copy).
	const encoded = packMap({
		pastDelta: 7,
		at: 4,
		stands: 2,
		lineDeltas: [10],
		runs: [
			[4, 0, false],
			[2, 10, true],
			[5, 8, false],
		],
	});
	// Output length = (4 + 2 + 5) + (7 - 4) = 14.
	const code = [encoded, { head: '/*h*/', place: [5, 12] }, undefined];

	// at < head clamps to 0 -> src 0, inner line 1 col 1, doc line 6 col 13.
	assert.deepEqual(placeKept(code, 2), [0, 6, 13, 1, 1]);
	// inside preamble [4, 7) relative to head -> stands=2, line 1 col 3.
	assert.deepEqual(placeKept(code, 5 + 4), [2, 6, 15, 1, 3]);
	// inside text run at relative pos 7 (inside = 4) -> src 10, line 2 col 1 (doc line 7 col 1).
	assert.deepEqual(placeKept(code, 5 + 7), [10, 7, 1, 2, 1]);
	// inside negative-delta copy run at relative pos 10 (inside = 7) -> src 8 + (7-6) = 9, line 1 col 10.
	assert.deepEqual(placeKept(code, 5 + 10), [9, 6, 22, 1, 10]);
	// past output end returns null.
	assert.equal(placeKept(code, 5 + 14), null);
});

test('placeCode hashes heldCodes lazily, clears source body, handles invalid inputs, and caps map at 4096', async () => {
	const { placeCode, codes, heldCodes, sha256Hex } = await loadPositionMaps();
	codes.clear();
	heldCodes.clear();

	const mapStr = packMap({
		pastDelta: 0,
		at: 0,
		stands: 0,
		lineDeltas: [],
		runs: [[5, 0, false]],
	});
	const held = [mapStr, { head: 'A', tail: 'B' }, '12345'];
	heldCodes.set(1, held);

	const expectedHash = sha256Hex('A12345B');
	assert.equal(placeCode({ getScriptHash: () => 123 }, 0), null);
	assert.equal(placeCode({ getScriptHash: () => expectedHash }, '0'), null);

	const placed = placeCode({ getScriptHash: () => expectedHash }, 3);
	assert.deepEqual(placed, [2, 1, 3, 1, 3]);
	assert.equal(held[2], undefined);
	assert.equal(heldCodes.size, 0);
	assert.equal(codes.has(expectedHash), true);

	// Pre-fill 4096 entries and confirm oldest is evicted when adding one more via heldCodes.
	codes.clear();
	for (let i = 0; i < 4096; i++) {
		codes.set(`h${i}`, [mapStr, {}, undefined]);
	}
	const extra = [mapStr, {}, 'extra'];
	heldCodes.set(2, extra);
	const extraHash = sha256Hex('extra');
	assert.deepEqual(
		placeCode({ getScriptHash: () => extraHash }, 0),
		[0, 1, 1, 1, 1],
	);
	assert.equal(codes.size, 4096);
	assert.equal(codes.has('h0'), false);
	assert.equal(codes.has(extraHash), true);
});

test('placeOrigin escapes script names, computes caller offset, and preserves text on misses', async () => {
	const { placeOrigin } = await loadPositionMaps();
	const name = 'https://a.test/app.js?v=1+2';
	const text = `    at eval (eval at run (${name}:3:15), <anonymous>:1:1)`;

	assert.equal(
		placeOrigin(
			text,
			{
				getLineNumber: () => 3,
				getColumnNumber: () => null,
				getPosition: () => 40,
			},
			name,
			() => [0, 1, 1, 1, 1],
		),
		text,
	);
	assert.equal(
		placeOrigin(
			text,
			{
				getLineNumber: () => 99,
				getColumnNumber: () => 10,
				getPosition: () => 40,
			},
			name,
			() => [0, 1, 1, 1, 1],
		),
		text,
	);
	assert.equal(
		placeOrigin(
			text,
			{
				getLineNumber: () => 3,
				getColumnNumber: () => 10,
				getPosition: () => 40,
			},
			name,
			() => null,
		),
		text,
	);

	let seenAt = -1;
	const replaced = placeOrigin(
		text,
		{
			getLineNumber: () => 3,
			getColumnNumber: () => 10,
			getPosition: () => 40,
		},
		name,
		(_site, at) => {
			seenAt = at;
			return [12, 99, 88, 7, 11];
		},
	);
	assert.equal(seenAt, 45);
	assert.equal(
		replaced,
		`    at eval (eval at run (${name}:7:11), <anonymous>:1:1)`,
	);
});
