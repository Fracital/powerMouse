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

const { siteDataTypes } = await loadModule('src/server/clearSiteData.ts');
const { documentEncodingOf, rememberDocumentEncoding } = await loadModule(
	'src/server/documentEncodings.ts',
);

describe('src/server/clearSiteData siteDataTypes', () => {
	test('accepts only properly quoted tokens and ignores unquoted or malformed entries', () => {
		assert.deepEqual(
			Array.from(siteDataTypes('"cookies", storage, "cache", "bad"extra, ""')),
			['cookies', 'cache', ''],
		);
		assert.deepEqual(Array.from(siteDataTypes('"*"')), ['*']);
		assert.deepEqual(Array.from(siteDataTypes(null)), []);
	});
});

describe('src/server/documentEncodings rememberDocumentEncoding and documentEncodingOf', () => {
	test('stores legacy encodings, clears on utf-8, and skips utf-16 variants', () => {
		rememberDocumentEncoding('c1', 'shift_jis');
		assert.equal(documentEncodingOf('c1'), 'shift_jis');

		rememberDocumentEncoding('c1', 'utf-8');
		assert.equal(documentEncodingOf('c1'), 'utf-8');

		rememberDocumentEncoding('c2', 'windows-1252');
		assert.equal(documentEncodingOf('c2'), 'windows-1252');

		rememberDocumentEncoding('c3', 'utf-16le');
		assert.equal(documentEncodingOf('c3'), 'utf-8');
		assert.equal(documentEncodingOf(undefined), 'utf-8');
	});
});
