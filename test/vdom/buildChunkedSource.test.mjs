import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}build-chunked-source-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export {
				buildChunkedSource,
				ESM_SCAN_WINDOW,
			} from './src/vdom/vdomWorker.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { buildChunkedSource, ESM_SCAN_WINDOW } = await import(
	pathToFileURL(bundlePath).href
);

function assertChunkInvariants(src, view) {
	assert.equal(view.len, src.length);
	assert.equal(view.chunks.length, view.starts.length);
	assert.equal(view.chunks.join(''), src);
	if (src.length <= ESM_SCAN_WINDOW) {
		assert.equal(view.isSingle, true);
		assert.equal(view.chunks.length, 1);
		assert.equal(view.starts[0], 0);
		return;
	}
	assert.equal(view.isSingle, false);
	assert.ok(view.chunks.length >= 2);
	let expectedStart = 0;
	for (let i = 0; i < view.chunks.length; i++) {
		const chunk = view.chunks[i];
		assert.equal(view.starts[i], expectedStart);
		assert.ok(chunk.length > 0, `chunk ${i} must be non-empty`);
		assert.ok(
			chunk.length <= ESM_SCAN_WINDOW,
			`chunk ${i} length ${chunk.length} exceeds ${ESM_SCAN_WINDOW}`,
		);
		expectedStart += chunk.length;
	}
	assert.equal(expectedStart, src.length);
}

test('buildChunkedSource round-trips small, multi-line, single-line minified, and >1MB inputs', () => {
	assertChunkInvariants('', buildChunkedSource(''));
	assertChunkInvariants(
		'export const x = 1;',
		buildChunkedSource('export const x = 1;'),
	);
	assertChunkInvariants(
		'a'.repeat(ESM_SCAN_WINDOW),
		buildChunkedSource('a'.repeat(ESM_SCAN_WINDOW)),
	);

	// Multi-line JS (~50 KB)
	const multiLine = Array.from(
		{ length: 900 },
		(_, i) => `export const line_${i} = ${i} + "hello_world_${i}";`,
	).join('\n');
	const multiView = buildChunkedSource(multiLine);
	assertChunkInvariants(multiLine, multiView);
	// Every non-final chunk in a short-line file should snap cleanly to a newline boundary.
	for (let i = 0; i < multiView.chunks.length - 1; i++) {
		assert.ok(
			multiView.chunks[i].endsWith('\n'),
			`expected chunk ${i} to end with newline`,
		);
	}

	// Single-line minified JS (~50 KB)
	const minified = Array.from(
		{ length: 1400 },
		(_, i) => `var v${i}=function(a){return a+${i}};`,
	).join('');
	const minView = buildChunkedSource(minified);
	assertChunkInvariants(minified, minView);
	for (let i = 0; i < minView.chunks.length - 1; i++) {
		assert.ok(
			minView.chunks[i].endsWith(';'),
			`expected chunk ${i} to end with semicolon`,
		);
	}

	// >1MB synthetic JS bundle with mixed statements and unicode
	const unit =
		'export function fn_0123456789(x){return x+"emoji:\u{1F680}_caf\u00e9";}\n';
	const largeSrc = unit.repeat(Math.ceil((1.2 * 1024 * 1024) / unit.length));
	assert.ok(largeSrc.length > 1024 * 1024);
	assertChunkInvariants(largeSrc, buildChunkedSource(largeSrc));
});

test('buildChunkedSource preserves line offsets, token boundaries, and UTF-16 surrogate pairs', () => {
	// Verify every newline offset in the original source matches starts[ci] + rel.
	const lines = Array.from(
		{ length: 400 },
		(_, i) => `const item_${i} = "${'x'.repeat(20 + (i % 35))}";`,
	);
	const src = lines.join('\n');
	const view = buildChunkedSource(src);
	assertChunkInvariants(src, view);

	const expectedNewlines = [];
	for (let i = 0; i < src.length; i++) {
		if (src.charCodeAt(i) === 10) expectedNewlines.push(i);
	}
	const actualNewlines = [];
	for (let ci = 0; ci < view.chunks.length; ci++) {
		const ch = view.chunks[ci];
		const base = view.starts[ci];
		for (let j = 0; j < ch.length; j++) {
			if (ch.charCodeAt(j) === 10) actualNewlines.push(base + j);
		}
	}
	assert.deepEqual(actualNewlines, expectedNewlines);

	// Identifier straddling ESM_SCAN_WINDOW without newline/semicolon should snap before token.
	const identSrc = `${' '.repeat(ESM_SCAN_WINDOW - 3)}import foo from "bar"`;
	const identView = buildChunkedSource(identSrc);
	assertChunkInvariants(identSrc, identView);
	assert.equal(identView.chunks[1].startsWith('import '), true);

	// UTF-16 surrogate pair straddling ESM_SCAN_WINDOW must not be split across chunks.
	const surrogateSrc = `${' '.repeat(ESM_SCAN_WINDOW - 1)}\u{1F600}${' '.repeat(200)}`;
	const surrogateView = buildChunkedSource(surrogateSrc);
	assertChunkInvariants(surrogateSrc, surrogateView);
	const lastCode = surrogateView.chunks[0].charCodeAt(
		surrogateView.chunks[0].length - 1,
	);
	const firstCode = surrogateView.chunks[1].charCodeAt(0);
	assert.ok(
		!(lastCode >= 0xd800 && lastCode <= 0xdbff),
		'chunk 0 must not end on a lone high surrogate',
	);
	assert.ok(
		!(firstCode >= 0xdc00 && firstCode <= 0xdfff),
		'chunk 1 must not start on a lone low surrogate',
	);

	// Unbroken identifier longer than ESM_SCAN_WINDOW still makes forward progress.
	const giantIdent = 'a'.repeat(ESM_SCAN_WINDOW * 3 + 17);
	assertChunkInvariants(giantIdent, buildChunkedSource(giantIdent));
});

test('buildChunkedSource is fast and low-memory on a 10 MB synthetic bundle', () => {
	const snippet =
		'export const v=function(e,t){return e&&t?e.length+t.length:0};/*pad*/\n';
	const targetBytes = 10 * 1024 * 1024;
	const bundle = snippet.repeat(Math.ceil(targetBytes / snippet.length));
	assert.ok(bundle.length >= targetBytes);

	// Warm up JIT once on a small multi-chunk string.
	buildChunkedSource(snippet.repeat(200));

	const heapBefore = process.memoryUsage().heapUsed;
	const t0 = performance.now();
	const view = buildChunkedSource(bundle);
	const elapsedMs = performance.now() - t0;
	const heapDeltaMB =
		(process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);

	assertChunkInvariants(bundle, view);
	assert.ok(
		elapsedMs < 500,
		`expected 10 MB chunking < 500ms, took ${elapsedMs.toFixed(2)}ms`,
	);
	assert.ok(
		heapDeltaMB < 64,
		`expected 10 MB heap delta < 64MB, got ${heapDeltaMB.toFixed(2)}MB`,
	);
});
