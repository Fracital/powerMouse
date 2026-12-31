import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w588-beh-'));
	const out = path.join(dir, 'env.mjs');
	await build({
		entryPoints: ['src/realm/environment.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualLocation setters, assign/replace/reload, toString, and toURL snapshot', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const calls = [];
		const input = new URL('https://loc.example:8443/a?x=1#top');
		const loc = new mod.VirtualLocation(input, (url, replace) => {
			calls.push([url, replace]);
		});

		// constructor clones input URL
		input.pathname = '/mutated';
		assert.equal(loc.href, 'https://loc.example:8443/a?x=1#top');
		assert.equal(loc.origin, 'https://loc.example:8443');
		assert.equal(loc.toString(), loc.href);

		loc.protocol = 'http:';
		assert.equal(loc.protocol, 'http:');
		loc.host = 'other.example:9000';
		assert.equal(loc.host, 'other.example:9000');
		loc.hostname = 'sub.example';
		assert.equal(loc.hostname, 'sub.example');
		loc.port = '9090';
		assert.equal(loc.port, '9090');
		loc.pathname = '/next';
		assert.equal(loc.pathname, '/next');
		loc.search = '?k=v';
		assert.equal(loc.search, '?k=v');
		loc.hash = '#sec';
		assert.equal(loc.hash, '#sec');

		loc.href = '/via-href';
		assert.equal(loc.href, 'http://sub.example:9090/via-href');

		loc.assign('/assigned');
		loc.replace('/replaced');
		loc.reload();

		const snap = loc.toURL();
		snap.pathname = '/snap-mutated';
		assert.equal(loc.pathname, '/replaced');

		assert.deepEqual(calls.slice(-3), [
			['http://sub.example:9090/assigned', false],
			['http://sub.example:9090/replaced', true],
			['http://sub.example:9090/replaced', true],
		]);
		assert.equal(calls.length, 11);
		assert.equal(calls[7][1], false);
	} finally {
		await cleanup();
	}
});
