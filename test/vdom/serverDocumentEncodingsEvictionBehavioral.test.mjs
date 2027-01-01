import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDocumentEncodings() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					rememberDocumentEncoding,
					documentEncodingOf,
				} from './src/server/documentEncodings.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('documentEncodings stores legacy encodings, skips utf-8/utf-16, and clears on overwrite', async () => {
	const { rememberDocumentEncoding, documentEncodingOf } =
		await loadDocumentEncodings();

	assert.equal(documentEncodingOf(undefined), 'utf-8');
	assert.equal(documentEncodingOf('missing'), 'utf-8');

	rememberDocumentEncoding(undefined, 'shift_jis');
	assert.equal(documentEncodingOf(undefined), 'utf-8');

	rememberDocumentEncoding('c1', 'shift_jis');
	assert.equal(documentEncodingOf('c1'), 'shift_jis');

	// utf-8 and utf-16 overwrite any previously stored legacy encoding
	rememberDocumentEncoding('c1', 'utf-8');
	assert.equal(documentEncodingOf('c1'), 'utf-8');

	rememberDocumentEncoding('c1', 'windows-1252');
	assert.equal(documentEncodingOf('c1'), 'windows-1252');
	rememberDocumentEncoding('c1', 'utf-16le');
	assert.equal(documentEncodingOf('c1'), 'utf-8');

	rememberDocumentEncoding('c2', 'utf-16be');
	assert.equal(documentEncodingOf('c2'), 'utf-8');
});

test('documentEncodings evicts oldest entries past KEPT=512 and refreshes recency on update', async () => {
	const { rememberDocumentEncoding, documentEncodingOf } =
		await loadDocumentEncodings();

	for (let i = 0; i < 512; i++) {
		rememberDocumentEncoding(`k${i}`, 'iso-8859-2');
	}
	// Re-inserting k0 moves it to newest so k1 is evicted next
	rememberDocumentEncoding('k0', 'euc-jp');
	rememberDocumentEncoding('k512', 'windows-1251');

	assert.equal(documentEncodingOf('k0'), 'euc-jp');
	assert.equal(documentEncodingOf('k1'), 'utf-8');
	assert.equal(documentEncodingOf('k2'), 'iso-8859-2');
	assert.equal(documentEncodingOf('k512'), 'windows-1251');
});
