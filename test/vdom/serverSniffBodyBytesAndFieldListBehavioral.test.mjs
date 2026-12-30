import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const sniffMod = await loadTsModule('src/server/sniff.ts');
const fieldListMod = await loadTsModule('src/server/fieldList.ts');

test('sniff detects HTML/XML documents, unknownMime, saysNosniff, nosniffType, and firstBytes', async () => {
	assert.equal(sniffMod.SNIFF_BYTES, 512);
	assert.equal(sniffMod.unknownMime(''), true);
	assert.equal(sniffMod.unknownMime('unknown/unknown'), true);
	assert.equal(sniffMod.unknownMime('text/html'), false);

	const enc = new TextEncoder();
	assert.equal(
		sniffMod.sniffDocument(enc.encode('  \n<!DOCTYPE html><html>')),
		'html',
	);
	assert.equal(
		sniffMod.sniffDocument(enc.encode('<script>1</script>')),
		'html',
	);
	assert.equal(
		sniffMod.sniffDocument(enc.encode('<?xml version="1.0"?>')),
		'xml',
	);
	assert.equal(sniffMod.sniffDocument(enc.encode('plain text only')), null);
	assert.equal(sniffMod.sniffDocument(new Uint8Array(0)), null);

	assert.equal(
		sniffMod.saysNosniff(new Headers({ 'x-content-type-options': 'nosniff' })),
		true,
	);
	assert.equal(
		sniffMod.saysNosniff(new Headers({ 'x-content-type-options': 'NOSNIFF' })),
		true,
	);
	assert.equal(sniffMod.saysNosniff(new Headers()), false);

	assert.equal(
		sniffMod.nosniffType('', 'unknown; charset=utf-8'),
		'text/plain; charset=utf-8',
	);
	assert.equal(sniffMod.nosniffType('*/*', null), 'text/plain');
	assert.equal(sniffMod.nosniffType('text/html', 'text/html'), null);

	const res = new Response(enc.encode('0123456789'));
	const head = await sniffMod.firstBytes(res, 4);
	assert.equal(new TextDecoder().decode(head), '0123');
	assert.equal(await res.text(), '0123456789');
});

test('fieldList returns header entries as tuple array', () => {
	const headers = new Headers({
		accept: 'text/html',
		'x-one': '1',
	});
	const list = fieldListMod.fieldList(headers);
	assert.ok(Array.isArray(list));
	assert.deepEqual(list, [
		['accept', 'text/html'],
		['x-one', '1'],
	]);
	assert.deepEqual(fieldListMod.fieldList(new Headers()), []);
});
