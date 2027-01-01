import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-pack-zip-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const entry = join(outDir, 'entry.ts');
	const outFile = join(outDir, 'bundle.mjs');
	writeFileSync(
		entry,
		[
			`export { writeZip } from ${JSON.stringify(join(process.cwd(), 'src/extensions/pack.ts'))};`,
			`export { readZip } from ${JSON.stringify(join(process.cwd(), 'src/extensions/zip.ts'))};`,
		].join('\n'),
	);
	await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('writeZip and readZip roundtrip manifest, deflated, empty, and stored entries bit-for-bit (E995)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { writeZip, readZip } = mod;
		const enc = new TextEncoder();
		const big = enc.encode('A'.repeat(1200));
		const files = {
			'manifest.json': enc.encode(
				JSON.stringify({ manifest_version: 3, name: 'Test', version: '1.0' }),
			),
			'big.txt': big,
			'empty.txt': new Uint8Array(0),
			'tiny.bin': enc.encode('ab'),
		};

		const archive = await writeZip(files);
		const entries = readZip(archive);
		const byName = new Map(entries.map((entry) => [entry.name, entry]));
		assert.deepEqual([...byName.keys()].sort(), Object.keys(files).sort());

		for (const [name, expected] of Object.entries(files)) {
			const actual = await byName.get(name).read();
			assert.deepEqual(actual, expected, `mismatch for ${name}`);
		}

		// Deterministic output for identical input files
		const archive2 = await writeZip(files);
		assert.deepEqual(archive2, archive);
	} finally {
		cleanup();
	}
});
