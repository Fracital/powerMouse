import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const sn = await esbuild.build({
		entryPoints: [path.resolve('src/server/sniff.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const bb = await esbuild.build({
		entryPoints: [path.resolve('src/server/bodyBytes.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const load = (code) =>
		import(
			'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
		);
	const [sniff, bodyBytes] = await Promise.all([
		load(sn.outputFiles[0].text),
		load(bb.outputFiles[0].text),
	]);
	return { ...sniff, ...bodyBytes };
}

test('sniffDocument, saysNosniff, nosniffType, and firstBytes handle HTML/XML/nosniff without deadlock', async () => {
	const { sniffDocument, saysNosniff, nosniffType, firstBytes, unknownMime } =
		await loadModules();
	const enc = new TextEncoder();

	assert.equal(unknownMime(''), true);
	assert.equal(unknownMime('*/*'), true);
	assert.equal(unknownMime('unknown/unknown'), true);
	assert.equal(unknownMime('noslash'), true);
	assert.equal(unknownMime('text/html'), false);

	assert.equal(
		sniffDocument(enc.encode('  \r\n\t<?XML version="1.0"?>')),
		'xml',
	);
	assert.equal(sniffDocument(enc.encode('  <!DOCTYPE HTML>')), 'html');
	assert.equal(sniffDocument(enc.encode('<htmlx>')), 'html');
	assert.equal(sniffDocument(enc.encode('plain text')), null);
	assert.equal(
		sniffDocument(new Uint8Array([0xef, 0xbb, 0xbf, 0x3c, 0x61])),
		null,
	);

	assert.equal(saysNosniff(new Headers()), false);
	assert.equal(
		saysNosniff(new Headers({ 'x-content-type-options': 'nosniff' })),
		true,
	);
	assert.equal(
		saysNosniff(new Headers({ 'x-content-type-options': ' NoSniff , x' })),
		true,
	);

	assert.equal(nosniffType('', '; charset=utf-8'), 'text/plain; charset=utf-8');
	assert.equal(nosniffType('*/*', '*/*'), 'text/plain');
	assert.equal(nosniffType('noslash', 'noslash'), 'text/plain');
	assert.equal(nosniffType('unknown/unknown', 'unknown/unknown'), null);
	assert.equal(nosniffType('text/html', 'text/html'), null);

	// count < body length must not deadlock on response.clone() tee branch
	const full = '<html>' + 'x'.repeat(1000) + '</html>';
	const res = new Response(full);
	const head = await firstBytes(res, 16);
	assert.equal(new TextDecoder().decode(head), full.slice(0, 16));
	assert.equal(await res.text(), full);

	assert.equal((await firstBytes(new Response(null), 16)).byteLength, 0);
});

test('BodyBytes handles empty, single-chunk, and multi-chunk handOver with buffer transfer', async () => {
	const { BodyBytes } = await loadModules();

	const empty = await BodyBytes.read(new Response(null));
	assert.equal(empty.size, 0);
	assert.equal(empty.handOver().byteLength, 0);

	// Single-chunk handOver copies so original bytes remain intact even if transferred
	const backing = new Uint8Array([0, 1, 2, 3, 4]);
	const single = new BodyBytes([backing.subarray(1, 4)]);
	assert.equal(single.size, 3);
	const singleBuf = single.handOver();
	assert.deepEqual(Array.from(new Uint8Array(singleBuf)), [1, 2, 3]);
	structuredClone(singleBuf, { transfer: [singleBuf] });
	assert.deepEqual(Array.from(single.bytes), [1, 2, 3]);

	// Multi-chunk handOver returns joined buffer and rebuilds from #chunks after detach
	const multi = new BodyBytes([
		new Uint8Array([10, 20]),
		new Uint8Array(0),
		new Uint8Array([30, 40]),
	]);
	assert.equal(multi.size, 4);
	const multiBuf = multi.handOver();
	assert.deepEqual(Array.from(new Uint8Array(multiBuf)), [10, 20, 30, 40]);
	structuredClone(multiBuf, { transfer: [multiBuf] });
	assert.deepEqual(Array.from(multi.bytes), [10, 20, 30, 40]);
});
