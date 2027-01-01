import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { rememberDocumentEncoding, documentEncodingOf } = await loadModule(
	'src/server/documentEncodings.ts',
);
const {
	LAZY_SOURCE_MIN_BYTES,
	SOURCE_ROUTE,
	storeScriptSource,
	matchScriptSourceSlice,
} = await loadModule('src/server/scriptSources.ts');

describe('src/server/documentEncodings', () => {
	test('remembers legacy encodings, ignores utf-8/utf-16, and evicts oldest past 512', () => {
		assert.equal(documentEncodingOf(undefined), 'utf-8');
		rememberDocumentEncoding(undefined, 'shift_jis');
		rememberDocumentEncoding('c1', 'shift_jis');
		assert.equal(documentEncodingOf('c1'), 'shift_jis');

		rememberDocumentEncoding('c1', 'utf-8');
		assert.equal(documentEncodingOf('c1'), 'utf-8');

		rememberDocumentEncoding('c2', 'windows-1252');
		rememberDocumentEncoding('c2', 'utf-16le');
		assert.equal(documentEncodingOf('c2'), 'utf-8');

		for (let i = 0; i < 512; i++) {
			rememberDocumentEncoding(`id-${i}`, 'windows-1252');
		}
		assert.equal(documentEncodingOf('id-0'), 'windows-1252');
		rememberDocumentEncoding('id-512', 'shift_jis');
		assert.equal(documentEncodingOf('id-0'), 'utf-8');
		assert.equal(documentEncodingOf('id-512'), 'shift_jis');
	});
});

describe('src/server/scriptSources', () => {
	test('stores and slices valid 9-char script sources while rejecting bad keys', async () => {
		assert.equal(LAZY_SOURCE_MIN_BYTES, 64 * 1024);
		assert.equal(SOURCE_ROUTE, 'fsrc/');

		storeScriptSource('bad-key', new Blob(['nope']));
		assert.equal(await matchScriptSourceSlice('bad-key'), null);

		const key = 'abc123xyz';
		storeScriptSource(key, new Blob(['function demo() { return 42; }']));
		assert.equal(
			await matchScriptSourceSlice(key),
			'function demo() { return 42; }',
		);
		assert.equal(await matchScriptSourceSlice(key, 9, 13), 'demo');
		assert.equal(await matchScriptSourceSlice('missing01'), null);
	});
});
