import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { packExtension } from './src/extensions/pack.ts';
				export { isCrx, parseCrx, EXTENSION_ID } from './src/extensions/crx.ts';
				export { readZip } from './src/extensions/zip.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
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

const mod = await loadBundle();

test('packExtension requires manifest.json and round-trips CRX3 through parseCrx and readZip with stable key id', async () => {
	await assert.rejects(
		() => mod.packExtension({ 'bg.js': new Uint8Array([1]) }),
		/needs a manifest\.json at its root\./,
	);

	const manifestBytes = new TextEncoder().encode(
		JSON.stringify({ manifest_version: 3, name: 'Packed', version: '1.0' }),
	);
	const files = { 'manifest.json': manifestBytes };

	const first = await mod.packExtension(files);
	assert.match(first.id, mod.EXTENSION_ID);
	assert.ok(typeof first.key === 'string' && first.key.length > 0);
	assert.equal(mod.isCrx(first.crx), true);

	const parsed = mod.parseCrx(first.crx);
	assert.equal(parsed.crxId, first.id);
	const entries = mod.readZip(parsed.zip);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].name, 'manifest.json');
	assert.deepEqual(await entries[0].read(), manifestBytes);

	// Re-packing with generated PEM key keeps same extension id and returns key: null
	const second = await mod.packExtension(files, first.key);
	assert.equal(second.id, first.id);
	assert.equal(second.key, null);
});
