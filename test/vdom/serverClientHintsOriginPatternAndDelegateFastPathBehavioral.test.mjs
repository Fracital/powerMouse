import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadClientHints() {
	const outDir = join(
		tmpdir(),
		`stomp-ch-origin-fast-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'clientHints.mjs');
	await esbuild.build({
		entryPoints: ['src/server/clientHints.ts'],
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

test('clientHints fast originPattern and parseDelegateCH match URL fallback on wildcards, ports, paths, and invalid inputs (P758/P759)', async () => {
	const { mod, cleanup } = await loadClientHints();
	try {
		const { parsePermissionsPolicy, parseDelegateCH } = mod;

		const policy = parsePermissionsPolicy(
			'geolocation=("https://a.example.com/path" "https://*.b.example.com" "http://c.test:8080" "ftp://bad.example" "http://127.0.0.1:8080")',
		);
		assert.deepEqual(policy.get('geolocation'), {
			all: false,
			self: false,
			origins: [
				'https://a.example.com',
				'https://*.b.example.com',
				'http://c.test:8080',
				'http://127.0.0.1:8080',
			],
		});

		const delegated = parseDelegateCH(
			'sec-ch-ua-arch https://cdn.example.com/foo https://OTHER.example:8443 ftp://drop.example not-a-url; SEC-CH-UA-MODEL http://sub.example.org/?q=1',
		);
		assert.deepEqual(delegated.get('sec-ch-ua-arch'), [
			'https://cdn.example.com',
			'https://other.example:8443',
		]);
		assert.deepEqual(delegated.get('sec-ch-ua-model'), [
			'http://sub.example.org',
		]);
	} finally {
		cleanup();
	}
});
