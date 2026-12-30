import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWebPlatform() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-xhr-clamp-'));
	const outfile = path.join(dir, 'mod.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualXMLHttpRequest clamps overflowing timeout to 0x7fffffff', async () => {
	const { mod, cleanup } = await loadWebPlatform();
	try {
		const xhr = new mod.VirtualXMLHttpRequest({
			baseURL: 'https://example.com/',
			transport: () => new Promise(() => {}),
		});
		let timedOut = false;
		xhr.addEventListener('timeout', () => {
			timedOut = true;
		});
		xhr.open('GET', '/slow');
		xhr.timeout = 1e15;
		xhr.send();
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(timedOut, false);
		xhr.abort();
	} finally {
		await cleanup();
	}
});
