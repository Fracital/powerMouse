import assert from 'node:assert/strict';
import fs from 'node:fs';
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

const cacheMod = await loadTsModule('src/server/cache.ts');
const charsetMod = await loadTsModule('src/server/charset.ts');

test('contentRange validates safe integers, ordering, and malformed headers', () => {
	assert.deepEqual(cacheMod.contentRange('bytes 0-9/10'), {
		from: 0,
		to: 9,
		size: 10,
	});
	assert.deepEqual(cacheMod.contentRange('  BYTES  5-5/100  '), {
		from: 5,
		to: 5,
		size: 100,
	});
	// start > end, end >= size, or missing size
	assert.equal(cacheMod.contentRange('bytes 10-5/20'), null);
	assert.equal(cacheMod.contentRange('bytes 0-10/10'), null);
	assert.equal(cacheMod.contentRange('bytes 0-9/*'), null);
	assert.equal(cacheMod.contentRange('bytes */10'), null);
	// negative or non-digit inputs
	assert.equal(cacheMod.contentRange('bytes -1-5/10'), null);
	assert.equal(cacheMod.contentRange('items 0-5/10'), null);
	assert.equal(cacheMod.contentRange(null), null);
	assert.equal(cacheMod.contentRange(''), null);
	// unsafe integer overflow (> MAX_SAFE_INTEGER)
	assert.equal(
		cacheMod.contentRange(
			'bytes 0-999999999999999999999/1000000000000000000000',
		),
		null,
	);
	assert.equal(
		cacheMod.contentRange(
			'bytes 9007199254740992-9007199254740993/9007199254740994',
		),
		null,
	);
});

test('askedRange handles open, closed, suffix, empty, and out-of-bounds ranges', () => {
	assert.equal(cacheMod.askedRange(null, 100), null);
	assert.equal(cacheMod.askedRange('bytes=-', 100), undefined);
	assert.equal(cacheMod.askedRange('bytes=-0', 100), undefined);
	assert.equal(cacheMod.askedRange('bytes=10-5', 100), undefined);
	assert.equal(cacheMod.askedRange('bytes=100-110', 100), undefined);
	assert.equal(cacheMod.askedRange('bytes=0-1, 2-3', 100), undefined);
	assert.deepEqual(cacheMod.askedRange('bytes=0-9', 100), {
		from: 0,
		to: 9,
		size: 100,
	});
	assert.deepEqual(cacheMod.askedRange('bytes=90-', 100), {
		from: 90,
		to: 99,
		size: 100,
	});
	assert.deepEqual(cacheMod.askedRange('bytes=50-500', 100), {
		from: 50,
		to: 99,
		size: 100,
	});
	assert.deepEqual(cacheMod.askedRange('bytes=-10', 100), {
		from: 90,
		to: 99,
		size: 100,
	});
	assert.deepEqual(cacheMod.askedRange('bytes=-500', 100), {
		from: 0,
		to: 99,
		size: 100,
	});
});

test('partitionedKey isolates sites and prevents delimiter collisions', () => {
	const a = cacheMod.partitionedKey(
		'https://c.example/x?a=1',
		'https://a.example',
		'https://b.example',
	);
	const b = cacheMod.partitionedKey(
		'https://c.example/x?a=1',
		'https://a.example/https://b.example',
		'',
	);
	assert.notEqual(a, b);
	assert.ok(a.startsWith('https://partition.stomp.invalid/'));
});

test('charset decodeText handles valid encodings and falls back to utf-8 on bad labels', () => {
	const bytes = new TextEncoder().encode('hello world');
	assert.equal(charsetMod.decodeText(bytes, 'utf-8'), 'hello world');
	assert.equal(
		charsetMod.decodeText(bytes, 'no-such-charset-label'),
		'hello world',
	);
	assert.equal(charsetMod.decodeText(bytes, ''), 'hello world');
	// valid UTF-8 with multibyte characters
	const utf8Bytes = new TextEncoder().encode('caf\u00e9 \u2603');
	assert.equal(charsetMod.decodeText(utf8Bytes, 'utf-8'), 'caf\u00e9 \u2603');
});

// Sanity check that the test file actually loaded source from disk without skipping
assert.ok(fs.existsSync('src/server/cache.ts'));
