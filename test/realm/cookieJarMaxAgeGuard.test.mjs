import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModule() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-jar-maxage-'));
	const outfile = path.join(dir, 'mod.mjs');
	await build({
		entryPoints: ['src/realm/environment.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualCookieJar guards empty and overflowing Max-Age attributes', async () => {
	const { mod, cleanup } = await loadModule();
	try {
		const jar = new mod.VirtualCookieJar();
		const url = new URL('https://example.com/');

		// Empty Max-Age= must be ignored instead of deleting the cookie
		jar.setCookie('empty=1; Max-Age=', url, true);
		assert.equal(jar.getCookieHeader(url), 'empty=1');

		// Overflowing positive Max-Age=1e308 must clamp to finite Date range
		jar.setCookie('huge=2; Max-Age=1e308', url, true);
		const huge = jar.list().find((c) => c.name === 'huge');
		assert.ok(huge);
		assert.equal(Number.isFinite(huge.expires), true);
		assert.equal(huge.expires, 8.64e15);

		// Overflowing negative Max-Age=-1e308 deletes the cookie immediately
		jar.setCookie('huge=2; Max-Age=-1e308', url, true);
		assert.equal(
			jar.list().find((c) => c.name === 'huge'),
			undefined,
		);
	} finally {
		await cleanup();
	}
});
