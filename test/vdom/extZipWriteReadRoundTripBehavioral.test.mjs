import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { writeZip } from './src/extensions/pack.ts';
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

test('writeZip and readZip round-trip empty, binary, and UTF-8 named entries', async () => {
	const enc = new TextEncoder();
	const manifestBytes = enc.encode('{"manifest_version":3,"name":"ZipTest"}');
	const binaryBytes = new Uint8Array([0, 1, 2, 254, 255]);
	const files = {
		'manifest.json': manifestBytes,
		'empty.txt': new Uint8Array(0),
		'data/caf\u00e9.bin': binaryBytes,
	};

	const zipped = await mod.writeZip(files);
	assert.ok(zipped instanceof Uint8Array);
	assert.ok(zipped.length > 0);

	const entries = mod.readZip(zipped);
	assert.equal(entries.length, 3);
	const byName = new Map(entries.map((e) => [e.name, e]));
	assert.equal(byName.get('empty.txt').method, 0);
	assert.deepEqual(await byName.get('empty.txt').read(), new Uint8Array(0));
	assert.deepEqual(await byName.get('manifest.json').read(), manifestBytes);
	assert.deepEqual(await byName.get('data/caf\u00e9.bin').read(), binaryBytes);
	assert.equal(byName.get('manifest.json').size, manifestBytes.length);
	assert.equal(byName.get('data/caf\u00e9.bin').size, binaryBytes.length);

	assert.throws(() => mod.readZip(zipped.subarray(0, 12)));
});
