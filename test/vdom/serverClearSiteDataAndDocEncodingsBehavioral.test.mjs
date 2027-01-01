import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const csd = await esbuild.build({
		entryPoints: [path.resolve('src/server/clearSiteData.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const de = await esbuild.build({
		entryPoints: [path.resolve('src/server/documentEncodings.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const load = (code) =>
		import(
			'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
		);
	const [clearSiteData, documentEncodings] = await Promise.all([
		load(csd.outputFiles[0].text),
		load(de.outputFiles[0].text),
	]);
	return { ...clearSiteData, ...documentEncodings };
}

test('siteDataTypes parses quoted tokens and rejects unquoted or nested-quote values', async () => {
	const { siteDataTypes } = await loadModules();

	assert.equal(siteDataTypes(null).size, 0);
	assert.equal(siteDataTypes('').size, 0);
	assert.equal(siteDataTypes('cookies, storage').size, 0);
	assert.equal(siteDataTypes('"cook"ies"').size, 0);
	assert.equal(siteDataTypes('"').size, 0);

	assert.deepEqual(Array.from(siteDataTypes('  "cookies" , "storage"  ')), [
		'cookies',
		'storage',
	]);
	assert.deepEqual(Array.from(siteDataTypes('"*"')), ['*']);
	assert.deepEqual(Array.from(siteDataTypes('cookies, "cache", bad"q"')), [
		'cache',
	]);
	assert.deepEqual(Array.from(siteDataTypes('""')), ['']);
});

test('rememberDocumentEncoding and documentEncodingOf handle legacy, utf-8 clear, utf-16 ignore, and FIFO cap', async () => {
	const { rememberDocumentEncoding, documentEncodingOf } = await loadModules();

	assert.equal(documentEncodingOf(undefined), 'utf-8');
	assert.equal(documentEncodingOf('unknown'), 'utf-8');

	rememberDocumentEncoding(undefined, 'windows-1252');
	rememberDocumentEncoding('c1', 'windows-1252');
	assert.equal(documentEncodingOf('c1'), 'windows-1252');

	// utf-8 clears previously remembered legacy encoding
	rememberDocumentEncoding('c1', 'utf-8');
	assert.equal(documentEncodingOf('c1'), 'utf-8');

	// utf-16le / utf-16be are ignored (and clear any prior entry for that client)
	rememberDocumentEncoding('c2', 'windows-1252');
	rememberDocumentEncoding('c2', 'utf-16le');
	assert.equal(documentEncodingOf('c2'), 'utf-8');
	rememberDocumentEncoding('c3', 'utf-16be');
	assert.equal(documentEncodingOf('c3'), 'utf-8');

	// Bounded FIFO eviction past 512 entries
	rememberDocumentEncoding('oldest', 'windows-1251');
	for (let i = 0; i < 520; i++) {
		rememberDocumentEncoding(`client-${i}`, 'iso-8859-2');
	}
	assert.equal(documentEncodingOf('oldest'), 'utf-8');
	assert.equal(documentEncodingOf('client-519'), 'iso-8859-2');
});
