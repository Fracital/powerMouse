import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					placeIn,
					placeCode,
					placeOrigin,
					placeKept,
					codes,
					readers,
				} from './src/inject/positionMaps.ts';
				export {
					positionParts,
					heldCodes,
					keepCode,
					keepPositions,
					placeOf,
					MAPPED,
				} from './src/inject/positionParts.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'position-stubs',
				setup(build) {
					const stubs = [
						[/functionSource$/, 'functionSource'],
						[/\.\.\/sha$/, 'sha'],
						[/ownCollections$/, 'ownCollections'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							functionSource: `
								export const kept = new Map();
								export function keptText(key) { return kept.get(key) ?? null; }
								export function nativeSource(fn) { return Function.prototype.toString.call(fn); }
							`,
							sha: `
								import { createHash } from 'node:crypto';
								export function sha256Hex(text) {
									return createHash('sha256').update(text).digest('hex');
								}
							`,
							ownCollections: `
								export class LazyMap extends Map {}
								export class LazyWeakMap extends WeakMap {}
							`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function pushVlq(n) {
	let out = '';
	let v = n;
	do {
		let digit = v & 31;
		v = Math.floor(v / 32);
		if (v > 0) digit |= 32;
		out += B64[digit];
	} while (v > 0);
	return out;
}

function encodeMap({ pastDelta, at, stands, lines, runs }) {
	let s =
		pushVlq(pastDelta) + pushVlq(at) + pushVlq(stands) + pushVlq(lines.length);
	for (let i = 1; i < lines.length; i++) {
		s += pushVlq(lines[i] - lines[i - 1]);
	}
	let ended = 0;
	for (const { length, src, isText } of runs) {
		const delta = src - ended;
		const zigzag = delta < 0 ? -delta * 2 - 1 : delta * 2;
		const packed = zigzag * 2 + (isText ? 1 : 0);
		s += pushVlq(length) + pushVlq(packed);
		ended = isText ? src : src + length;
	}
	return s;
}

test('positionMaps decodes VLQ maps and places positions for files, kept code, and eval origins', async () => {
	const {
		placeIn,
		placeKept,
		placeOrigin,
		placeCode,
		codes,
		heldCodes,
		readers,
	} = await loadModules();

	// File map with inline lines [0, 6, 12] and two runs:
	// - out[0..5) -> copy from src 0..5
	// - out[5..8) -> text pinned at src 10
	// - out[8..14) -> copy from src 12..18
	const mapText = encodeMap({
		pastDelta: 0,
		at: 0,
		stands: 0,
		lines: [0, 6, 12],
		runs: [
			{ length: 5, src: 0, isText: false },
			{ length: 3, src: 10, isText: true },
			{ length: 6, src: 12, isText: false },
		],
	});
	// Embed map inside function(){/*...*/}
	const mapFn = new Function(`return function(){/*${mapText}*/};`)();
	const fnLen = mapFn.toString().length;

	// Inside the map function itself [0, fnLen), placeRead returns `stands` (0)
	assert.deepEqual(placeIn('', mapFn, 2), [0, 1, 1]);
	// Position inside first copy run after map function (fnLen + 2 -> src 2, line 1, col 3)
	assert.deepEqual(placeIn('', mapFn, fnLen + 2), [2, 1, 3]);
	// Position inside text run (fnLen + 6 -> src 10, line 2, col 5)
	assert.deepEqual(placeIn('', mapFn, fnLen + 6), [10, 2, 5]);
	// Position inside second copy run (fnLen + 10 -> src 14, line 3, col 3)
	assert.deepEqual(placeIn('', mapFn, fnLen + 10), [14, 3, 3]);

	// placeKept applies head offset and document place offset
	// With pastDelta=0, at=0, own=0, [at, past) is empty so offsets map straight into runs
	const keptMapText = encodeMap({
		pastDelta: 0,
		at: 0,
		stands: 0,
		lines: [0, 4],
		runs: [{ length: 10, src: 0, isText: false }],
	});
	const codeEntry = [
		keptMapText,
		{ head: '/*h*/', tail: '', place: [10, 3] },
		'0123456789',
		undefined,
		undefined,
	];
	// Past end returns null (head=5, known.length=10)
	assert.equal(placeKept(codeEntry, 15), null);
	// Inside first run with head=5: at=11 -> inside=6 -> line 2, col 3 -> doc line 12, doc col 3
	assert.deepEqual(placeKept(codeEntry, 11), [6, 12, 3, 2, 3]);

	// placeCode flushes heldCodes into codes indexed by SHA-256 of head+output+tail
	const output = 'console.log(1);';
	const head = '/*a*/';
	const tail = '/*b*/';
	const expectedHash = readers.hash(head + output + tail);
	const codeEntry2 = [
		keptMapText,
		{ head, tail, place: [0, 0] },
		output,
		undefined,
		undefined,
	];
	heldCodes.set(999, codeEntry2);
	const placedByHash = placeCode(
		{ getScriptHash: () => expectedHash },
		head.length + 6,
	);
	assert.deepEqual(placedByHash, [6, 2, 3, 2, 3]);
	assert.equal(heldCodes.size, 0);
	assert.equal(codes.get(expectedHash), codeEntry2);
	assert.equal(codeEntry2[2], undefined);

	// placeOrigin rewrites eval origin coordinates using placed callback
	const below = {
		getLineNumber: () => 5,
		getColumnNumber: () => 12,
		getPosition: () => 100,
	};
	const originText =
		'eval at foo (https://example.test/app.js:5:15), <anonymous>:1:1';
	const rewritten = placeOrigin(
		originText,
		below,
		'https://example.test/app.js',
		(_site, at) => {
			assert.equal(at, 103);
			return [103, 9, 4, 9, 4];
		},
	);
	assert.equal(
		rewritten,
		'eval at foo (https://example.test/app.js:9:4), <anonymous>:1:1',
	);
});

test('positionParts keeps weak file maps and routes placeOf through positionParts.maps', async () => {
	const { positionParts, keepPositions, placeOf, readers } =
		await loadModules();

	assert.equal(
		keepPositions(123, 'k', () => {}),
		false,
	);
	assert.equal(
		keepPositions('https://example.test/a.js', 'k', 'not-fn'),
		false,
	);

	const mapText = encodeMap({
		pastDelta: 0,
		at: 0,
		stands: 0,
		lines: [0, 5],
		runs: [{ length: 10, src: 0, isText: false }],
	});
	const mapFn = new Function(`return function(){/*${mapText}*/};`)();
	const fnLen = mapFn.toString().length;
	assert.equal(keepPositions('https://example.test/a.js', 'k', mapFn), true);

	// Before positionParts.maps is installed, placeOf returns null
	assert.equal(placeOf('https://example.test/a.js', fnLen + 6), null);

	positionParts.maps = () => readers;
	assert.deepEqual(placeOf('https://example.test/a.js', fnLen + 6), [6, 2, 2]);
	assert.equal(placeOf('https://example.test/missing.js', fnLen + 6), null);
});
