import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadPack() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { packExtension, writeZip } from './src/extensions/pack.ts';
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
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('writeZip produces deterministic byte-identical output regardless of key order', async () => {
	const { writeZip } = await loadPack();
	const enc = new TextEncoder();
	const a = await writeZip({
		'b.txt': enc.encode('beta beta beta beta beta beta'),
		'a.txt': enc.encode('hi'),
	});
	const b = await writeZip({
		'a.txt': enc.encode('hi'),
		'b.txt': enc.encode('beta beta beta beta beta beta'),
	});
	assert.deepEqual(a, b);
});

test('packExtension validates manifest and PEM key and preserves extension id when re-signing', async () => {
	const { packExtension, parseCrx } = await loadPack();
	const enc = new TextEncoder();
	const files = {
		'manifest.json': enc.encode(
			JSON.stringify({ manifest_version: 3, name: 'PackTest', version: '1.0' }),
		),
	};

	await assert.rejects(() => packExtension({}), /manifest\.json/);
	await assert.rejects(
		() => packExtension(files, '-----BEGIN RSA PRIVATE KEY-----\nabc\n'),
		/PKCS#8 PEM/,
	);
	await assert.rejects(
		() =>
			packExtension(
				files,
				'-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n',
			),
		/not an RSA key/,
	);

	const first = await packExtension(files);
	assert.ok(first.key?.includes('-----BEGIN PRIVATE KEY-----'));
	assert.match(first.id, /^[a-p]{32}$/);
	assert.equal(parseCrx(first.crx).crxId, first.id);

	const second = await packExtension(files, first.key);
	assert.equal(second.key, null);
	assert.equal(second.id, first.id);
	assert.equal(parseCrx(second.crx).crxId, first.id);
});
