import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadRewrites() {
	const outDir = join(
		tmpdir(),
		`stomp-client-top-site-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'rewrites.mjs');
	await esbuild.build({
		entryPoints: ['src/server/rewrites.ts'],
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

test('server rewrites: clientTopSiteOf and clientShieldsHostOf resolve routed client origins', async () => {
	const prevLocation = globalThis.location;
	const prevClients = globalThis.clients;
	const clientsById = new Map();
	globalThis.location = new URL('https://proxy.test/sw.js');
	globalThis.clients = {
		get: async (id) => clientsById.get(id) ?? undefined,
	};
	const { mod, cleanup } = await loadRewrites();
	try {
		const codec = {
			encode: (s) => encodeURIComponent(s),
			decode: (s) => decodeURIComponent(s),
		};
		const directory = '/stomp/d1/';
		const prefix = `https://proxy.test${directory}`;

		// Missing client returns null
		assert.equal(await mod.clientTopSiteOf('missing', directory, codec), null);
		assert.equal(
			await mod.clientShieldsHostOf('missing', directory, codec),
			null,
		);

		// Top-level routed document client
		clientsById.set('c-top', {
			id: 'c-top',
			url: `${prefix}html/${codec.encode('https://sub.example.com/page')}`,
		});
		assert.equal(
			await mod.clientTopSiteOf('c-top', directory, codec),
			'https://example.com',
		);
		assert.equal(
			await mod.clientShieldsHostOf('c-top', directory, codec),
			'sub.example.com',
		);

		// Unrouted client URL returns null
		clientsById.set('c-unrouted', {
			id: 'c-unrouted',
			url: 'https://proxy.test/about.html',
		});
		assert.equal(
			await mod.clientTopSiteOf('c-unrouted', directory, codec),
			null,
		);
		assert.equal(
			await mod.clientShieldsHostOf('c-unrouted', directory, codec),
			null,
		);
	} finally {
		cleanup();
		if (prevLocation === undefined) delete globalThis.location;
		else globalThis.location = prevLocation;
		if (prevClients === undefined) delete globalThis.clients;
		else globalThis.clients = prevClients;
	}
});
