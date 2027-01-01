import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadHttp3Module() {
	const outDir = join(
		tmpdir(),
		`stomp-h3-dnshost-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'http3.mjs');
	await esbuild.build({
		entryPoints: ['src/transport/http3/Http3Transport.ts'],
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

test('Http3Transport bundles cleanly and exports default class and blackholeDelay (W838)', async () => {
	const { mod, cleanup } = await loadHttp3Module();
	try {
		assert.equal(typeof mod.default, 'function');
		assert.equal(typeof mod.blackholeDelay, 'function');
		const base = {
			ready: true,
			init: async () => {},
			request: async () => {
				throw new Error('unused');
			},
			connect: () => {
				throw new Error('unused');
			},
		};
		const valid = new mod.default(base, {
			dns: 'https://cloudflare-dns.com/dns-query',
		});
		assert.equal(valid.base, base);
		const invalid = new mod.default(base, { dns: 'not-a-url' });
		assert.equal(invalid.base, base);
		const empty = new mod.default(base, {});
		assert.equal(empty.base, base);
	} finally {
		cleanup();
	}
});
