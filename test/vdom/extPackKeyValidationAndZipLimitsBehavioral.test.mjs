import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadPack() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { packExtension, writeZip } from './src/extensions/pack.ts';
				export { readZip } from './src/extensions/zip.ts';
				export { parseCrx } from './src/extensions/crx.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

const enc = new TextEncoder();
const dec = new TextDecoder();

test('writeZip is deterministic across key order and handles stored and deflated files', async () => {
	const { readZip, writeZip } = await loadPack();

	const big = enc.encode('A'.repeat(256));
	const tiny = enc.encode('hi');
	const z1 = await writeZip({ 'b.txt': big, 'a.txt': tiny });
	const z2 = await writeZip({ 'a.txt': tiny, 'b.txt': big });
	assert.deepEqual(z1, z2);

	const entries = readZip(z1);
	assert.deepEqual(
		entries.map((e) => e.name),
		['a.txt', 'b.txt'],
	);
	assert.equal(entries[0].method, 0);
	assert.equal(entries[1].method, 8);
	assert.equal(dec.decode(await entries[0].read()), 'hi');
	assert.equal(dec.decode(await entries[1].read()), 'A'.repeat(256));
});

test('packExtension validates manifest and PEM keys and preserves extension id when re-signing', async () => {
	const { packExtension, parseCrx, readZip } = await loadPack();

	await assert.rejects(packExtension({ 'other.txt': enc.encode('x') }), {
		message: 'An extension to pack needs a manifest.json at its root.',
	});

	const files = {
		'manifest.json': enc.encode('{"name":"PackTest","manifest_version":3}'),
	};
	await assert.rejects(
		packExtension(
			files,
			'-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
		),
		/PKCS#8 PEM/,
	);
	await assert.rejects(
		packExtension(
			files,
			'-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
		),
		/not an RSA key Chrome could use/,
	);

	const first = await packExtension(files);
	assert.equal(typeof first.key, 'string');
	assert.equal(first.key.includes('-----BEGIN PRIVATE KEY-----'), true);
	const parsed1 = parseCrx(first.crx);
	assert.equal(parsed1.crxId, first.id);
	const [manifestEntry] = readZip(parsed1.zip);
	assert.equal(manifestEntry.name, 'manifest.json');
	assert.equal(
		dec.decode(await manifestEntry.read()),
		'{"name":"PackTest","manifest_version":3}',
	);

	// Re-packing with the generated PEM keeps the exact same id and returns key: null.
	const second = await packExtension(files, first.key);
	assert.equal(second.key, null);
	assert.equal(second.id, first.id);
	assert.equal(parseCrx(second.crx).crxId, first.id);
});
