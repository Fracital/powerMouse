import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadEnvironment() {
	const outDir = join(
		tmpdir(),
		`stomp-vcookie-maxage-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'environment.mjs');
	await esbuild.build({
		entryPoints: ['src/realm/environment.ts'],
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

test('VirtualCookieJar.setCookie ignores non-decimal Max-Age literals per RFC 6265', async () => {
	const { mod, cleanup } = await loadEnvironment();
	try {
		const url = new URL('https://example.com/');
		const jar = new mod.VirtualCookieJar();

		// Invalid non-decimal Max-Age literals must be ignored (not delete or set expiry).
		for (const bad of ['0x0', '0x10', '1e2', '1.5', '+60', ' 60', '']) {
			jar.setCookie(`k=1; Max-Age=${bad}`, url, true);
			assert.equal(jar.getCookieHeader(url), 'k=1', `Max-Age=${bad}`);
		}

		// Valid integer Max-Age=-1 and Max-Age=0 delete the cookie.
		jar.setCookie('k=1; Max-Age=-1', url, true);
		assert.equal(jar.getCookieHeader(url), '');

		jar.setCookie('k=2; Max-Age=60', url, true);
		assert.equal(jar.getCookieHeader(url), 'k=2');

		jar.setCookie('k=2; Max-Age=0', url, true);
		assert.equal(jar.getCookieHeader(url), '');
	} finally {
		cleanup();
	}
});
