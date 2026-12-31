import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, name) {
	const outDir = join(
		tmpdir(),
		`stomp-${name}-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${name}.mjs`);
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

test('server serviceWorkers: nativeServiceWorker snapshots and caches global shape', async () => {
	const prev = globalThis.ServiceWorkerRegistration;
	class FakeSWReg {
		update() {}
		unregister() {}
	}
	globalThis.ServiceWorkerRegistration = FakeSWReg;
	const { mod, cleanup } = await loadModule(
		'src/server/serviceWorkers.ts',
		'nativeSw',
	);
	try {
		const shape = mod.nativeServiceWorker();
		assert.equal(Array.isArray(shape.names), true);
		assert.equal(shape.names.includes('Object'), true);
		assert.equal(shape.registration.includes('update'), true);
		assert.equal(shape.registration.includes('unregister'), true);
		// Second call returns the cached object
		assert.equal(mod.nativeServiceWorker(), shape);
	} finally {
		cleanup();
		if (prev === undefined) delete globalThis.ServiceWorkerRegistration;
		else globalThis.ServiceWorkerRegistration = prev;
	}
});

test('server extensions packages: readUnpacked rejects bad manifests and skips non-ArrayBuffer entries', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/packages.ts',
		'unpackedEdge',
	);
	try {
		const enc = new TextEncoder();
		const toBuf = (s) => {
			const u = enc.encode(s);
			return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength);
		};

		// Malformed JSON manifest
		await assert.rejects(
			() => mod.readUnpacked({ 'manifest.json': toBuf('{bad') }, 'bad.zip'),
			/not valid JSON/,
		);

		// Non-object JSON manifest rejected
		await assert.rejects(
			() => mod.readUnpacked({ 'manifest.json': toBuf('[]') }, 'arr.zip'),
			/no "name"/,
		);

		// Unsupported manifest_version
		await assert.rejects(
			() =>
				mod.readUnpacked(
					{
						'manifest.json': toBuf(
							JSON.stringify({ manifest_version: 1, name: 'Old' }),
						),
					},
					'mv1.zip',
				),
			/manifest_version/,
		);

		// Non-ArrayBuffer entry is skipped cleanly while valid files stay indexed
		const pkg = await mod.readUnpacked(
			{
				'manifest.json': toBuf(
					JSON.stringify({ manifest_version: 3, name: 'Ok', version: '1.0' }),
				),
				'good.js': toBuf('export {};'),
				'skip.js': 'not-an-arraybuffer',
			},
			'ok.zip',
		);
		assert.ok(pkg.index['good.js']);
		assert.equal(pkg.index['skip.js'], undefined);
	} finally {
		cleanup();
	}
});
