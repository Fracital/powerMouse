import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadHttpAuth() {
	const outDir = join(
		tmpdir(),
		`stomp-http-auth-scheme-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'httpAuth.mjs');
	await esbuild.build({
		entryPoints: ['src/server/httpAuth.ts'],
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

test('server httpAuth requestIdentity rejects scheme downgrade and mismatch while keeping http->https upgrade', async () => {
	const { mod, cleanup } = await loadHttpAuth();
	try {
		const { requestIdentity } = mod;

		// Same-scheme matches keep credentials
		assert.deepEqual(
			requestIdentity(
				'user:pass https://example.com/a?x=1',
				new URL('https://example.com/a?x=1'),
			),
			{ user: 'user', password: 'pass' },
		);
		assert.deepEqual(
			requestIdentity(
				'user:pass http://example.com/a',
				new URL('http://example.com/a'),
			),
			{ user: 'user', password: 'pass' },
		);

		// Upgrade from http:// to https:// keeps credentials
		assert.deepEqual(
			requestIdentity(
				'user:pass http://example.com/a',
				new URL('https://example.com/a'),
			),
			{ user: 'user', password: 'pass' },
		);

		// Downgrade from https:// to http:// must drop credentials
		assert.equal(
			requestIdentity(
				'user:pass https://example.com/a',
				new URL('http://example.com/a'),
			),
			null,
		);

		// Other scheme mismatches must drop credentials
		assert.equal(
			requestIdentity(
				'user:pass ftp://example.com/a',
				new URL('https://example.com/a'),
			),
			null,
		);
		assert.equal(
			requestIdentity(
				'user:pass ws://example.com/a',
				new URL('http://example.com/a'),
			),
			null,
		);

		// Host/path/search mismatches still drop credentials
		assert.equal(
			requestIdentity(
				'user:pass http://other.com/a',
				new URL('https://example.com/a'),
			),
			null,
		);
		assert.equal(
			requestIdentity(
				'user:pass http://example.com/b',
				new URL('https://example.com/a'),
			),
			null,
		);
	} finally {
		cleanup();
	}
});
