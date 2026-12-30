import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('xhrText: parses MIME types, overrides, XML detection, BOMs, and charsets', async () => {
	const mod = await bundleAndImport('src/inject/xhrText.ts');

	assert.equal(mod.parseMime(null), null);
	assert.equal(mod.parseMime('not-a-mime'), null);
	assert.deepEqual(mod.parseMime('Text/Plain; charset="ISO-8859-1"'), {
		essence: 'text/plain',
		charset: 'ISO-8859-1',
	});
	assert.deepEqual(mod.overrideMime('bad'), {
		essence: 'application/octet-stream',
		charset: null,
	});
	assert.deepEqual(
		mod.finalMime(
			{ essence: 'text/plain', charset: 'utf-8' },
			'text/html; charset=latin1',
		),
		{ essence: 'text/plain', charset: 'utf-8' },
	);
	assert.deepEqual(
		mod.finalMime(
			{ essence: 'text/plain', charset: null },
			'text/html; charset=latin1',
		),
		{ essence: 'text/plain', charset: 'latin1' },
	);

	assert.equal(mod.isXMLType('text/xml'), true);
	assert.equal(mod.isXMLType('application/xml'), true);
	assert.equal(mod.isXMLType('image/svg+xml'), true);
	assert.equal(mod.isXMLType('text/html'), false);

	assert.equal(mod.decodeText(new ArrayBuffer(0), 'utf-8'), '');
	assert.equal(
		mod.decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]).buffer, 'latin1'),
		'a',
	);
	assert.equal(
		mod.decodeText(new Uint8Array([0xfe, 0xff, 0x00, 0x41]).buffer, 'utf-8'),
		'A',
	);
	assert.equal(
		mod.decodeText(new Uint8Array([0xff, 0xfe, 0x42, 0x00]).buffer, 'utf-8'),
		'B',
	);
	const xmlBytes = new TextEncoder().encode(
		'<?xml version="1.0" encoding="iso-8859-1"?><r>\xe9</r>',
	);
	xmlBytes[xmlBytes.length - 5] = 0xe9;
	assert.equal(
		mod.decodeText(
			new Uint8Array([
				...new TextEncoder().encode(
					'<?xml version="1.0" encoding="iso-8859-1"?>',
				),
				0xe9,
			]).buffer,
			null,
			true,
		),
		'<?xml version="1.0" encoding="iso-8859-1"?>é',
	);
	// Invalid charset falls back to UTF-8.
	assert.equal(
		mod.decodeText(new TextEncoder().encode('hi').buffer, 'no-such-charset'),
		'hi',
	);
});

test('requestVerdict: delegates to client.requestVerdict or returns false', async () => {
	const { requestRefused } = await bundleAndImport(
		'src/inject/requestVerdict.ts',
	);
	const url = new URL('https://example.test/api');
	assert.equal(requestRefused({}, 'connect-src', url), false);

	const seen = [];
	const client = {
		requestVerdict(directive, target, reportTimes, sourced) {
			seen.push({ directive, href: target.href, reportTimes, sourced });
			return true;
		},
	};
	assert.equal(requestRefused(client, 'connect-src', url, 2, true), true);
	assert.deepEqual(seen, [
		{
			directive: 'connect-src',
			href: 'https://example.test/api',
			reportTimes: 2,
			sourced: true,
		},
	]);
});

test('ownCollections: resists prototype tampering on WeakMap, Map, and Set', async () => {
	const { OwnWeakMap, OwnWeakSet, LazyWeakMap, LazyWeakSet, LazyMap, LazySet } =
		await bundleAndImport('src/inject/ownCollections.ts');

	const origWeakGet = WeakMap.prototype.get;
	const origMapGet = Map.prototype.get;
	const origSetHas = Set.prototype.has;
	WeakMap.prototype.get = () => 'tampered';
	Map.prototype.get = () => 'tampered';
	Set.prototype.has = () => true;
	try {
		const k = {};
		const wm = new OwnWeakMap();
		wm.set(k, 42);
		assert.equal(wm.has(k), true);
		assert.equal(wm.get(k), 42);
		assert.equal(wm.delete(k), true);
		assert.equal(wm.get(k), undefined);

		const ws = new OwnWeakSet();
		assert.equal(ws.has(k), false);
		ws.add(k);
		assert.equal(ws.has(k), true);
		assert.equal(ws.delete(k), true);

		const lwm = new LazyWeakMap();
		assert.equal(lwm.get(k), undefined);
		lwm.set(k, 'v');
		assert.equal(lwm.get(k), 'v');

		const lws = new LazyWeakSet();
		assert.equal(lws.has(k), false);
		lws.add(k);
		assert.equal(lws.has(k), true);

		const lm = new LazyMap();
		assert.equal(lm.size, 0);
		assert.deepEqual([...lm.keys()], []);
		lm.set('a', 1);
		assert.equal(lm.size, 1);
		assert.equal(lm.get('a'), 1);
		assert.deepEqual([...lm.entries()], [['a', 1]]);
		lm.clear();
		assert.equal(lm.size, 0);

		const ls = new LazySet();
		assert.equal(ls.size, 0);
		assert.equal(ls.has('x'), false);
		ls.add('x');
		assert.equal(ls.size, 1);
		assert.equal(ls.has('x'), true);
		assert.deepEqual([...ls.values()], ['x']);
		ls.clear();
		assert.equal(ls.size, 0);
	} finally {
		WeakMap.prototype.get = origWeakGet;
		Map.prototype.get = origMapGet;
		Set.prototype.has = origSetHas;
	}
});
