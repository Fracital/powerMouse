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
		`stomp-integrity-reqclients-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const entry = join(outDir, 'entry.ts');
	const outFile = join(outDir, 'bundle.mjs');
	writeFileSync(
		entry,
		[
			`export { registerIntegrityLoads, importMapIntegrity } from ${JSON.stringify(join(process.cwd(), 'src/server/integrityLoads.ts'))};`,
			`export { noteRequestClients, noteBlobWorker, creatorOf, dedicatedOwnerOf, requestOwner, goneClients } from ${JSON.stringify(join(process.cwd(), 'src/server/requestClients.ts'))};`,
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

test('integrityLoads merges import map entries first-wins and strips fragments (E1041)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { registerIntegrityLoads, importMapIntegrity } = mod;
		const routes = new Map();
		registerIntegrityLoads({ routes });
		const handler = [...routes.values()][0];
		assert.equal(typeof handler, 'function');

		// Invalid JSON returns 400
		const bad = await handler(
			new Request('https://proxy.local/sri/importmap', {
				method: 'POST',
				body: '{bad',
			}),
			'/sri/importmap',
			{ clientId: 'c1' },
		);
		assert.equal(bad.status, 400);

		const send = (clientId, entries) =>
			handler(
				new Request('https://proxy.local/sri/importmap', {
					method: 'POST',
					body: JSON.stringify([entries]),
				}),
				'/sri/importmap',
				{ clientId },
			);

		await send('c1', [
			['https://cdn.example/a.js#frag1', 'sha384-first'],
			['https://cdn.example/b.js', 'sha256-b'],
			['ignored-non-array'],
		]);
		await send('c1', [
			['https://cdn.example/a.js#frag2', 'sha384-second'],
			['https://cdn.example/c.js', 'sha512-c'],
		]);

		assert.equal(
			importMapIntegrity('c1', 'https://cdn.example/a.js#other'),
			'sha384-first',
		);
		assert.equal(
			importMapIntegrity('c1', 'https://cdn.example/b.js'),
			'sha256-b',
		);
		assert.equal(
			importMapIntegrity('c1', 'https://cdn.example/c.js'),
			'sha512-c',
		);
		assert.equal(importMapIntegrity('c2', 'https://cdn.example/a.js'), null);
		assert.equal(
			importMapIntegrity(undefined, 'https://cdn.example/a.js'),
			null,
		);
	} finally {
		cleanup();
	}
});

test('requestClients tracks worker creator chains, excludes shared workers from dedicatedOwnerOf, and prunes goneClients', async () => {
	const { mod, cleanup } = await loadModules();
	const prevClients = globalThis.clients;
	try {
		const {
			noteRequestClients,
			creatorOf,
			dedicatedOwnerOf,
			requestOwner,
			goneClients,
		} = mod;

		noteRequestClients('document', '', 'doc-1');
		noteRequestClients('worker', 'doc-1', 'worker-1');
		noteRequestClients('worker', 'worker-1', 'worker-2');
		noteRequestClients('sharedworker', 'doc-1', 'shared-1');
		noteRequestClients('worker', 'shared-1', 'worker-under-shared');

		assert.equal(creatorOf('worker-1'), 'doc-1');
		assert.equal(requestOwner('worker-2'), 'doc-1');
		assert.equal(dedicatedOwnerOf('worker-2'), 'doc-1');
		assert.equal(dedicatedOwnerOf('shared-1'), undefined);
		assert.equal(dedicatedOwnerOf('worker-under-shared'), undefined);

		globalThis.clients = {
			matchAll: async () => [{ id: 'doc-1' }],
		};
		const gone = await goneClients(['doc-1', 'worker-1', 'shared-1']);
		assert.deepEqual(gone, ['worker-1', 'shared-1']);
		assert.equal(creatorOf('worker-1'), undefined);
	} finally {
		globalThis.clients = prevClients;
		cleanup();
	}
});
