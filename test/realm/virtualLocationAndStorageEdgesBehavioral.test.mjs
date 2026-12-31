import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w442-beh-'));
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

test('VirtualStorage handles numeric key bounds, coercion, removeItem, and clear', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const s = new mod.VirtualStorage();
		assert.equal(s.length, 0);
		assert.equal(s.key(0), null);
		assert.equal(s.key(-1), null);
		assert.equal(s.key(Number.NaN), null);

		s.setItem('a', 123);
		s.setItem('b', 'two');
		assert.equal(s.length, 2);
		assert.equal(s.getItem('a'), '123');
		assert.equal(s.getItem('missing'), null);
		assert.equal(s.key(0), 'a');
		assert.equal(s.key(1), 'b');
		assert.equal(s.key(2), null);

		s.removeItem('a');
		assert.equal(s.length, 1);
		assert.equal(s.getItem('a'), null);

		s.clear();
		assert.equal(s.length, 0);
	} finally {
		await cleanup();
	}
});

test('VirtualLocation tracks URL components and assign/replace/reload callbacks', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const events = [];
		const loc = new mod.VirtualLocation(
			new URL('https://example.org:8443/path?a=1#h'),
			(url, replace) => events.push([replace ? 'replace' : 'assign', url]),
		);
		assert.equal(loc.origin, 'https://example.org:8443');
		assert.equal(loc.host, 'example.org:8443');
		assert.equal(loc.hostname, 'example.org');
		assert.equal(loc.port, '8443');
		assert.equal(loc.pathname, '/path');
		assert.equal(loc.search, '?a=1');
		assert.equal(loc.hash, '#h');

		loc.assign('/next');
		assert.equal(loc.href, 'https://example.org:8443/next');
		loc.replace('/replaced?b=2');
		assert.equal(loc.href, 'https://example.org:8443/replaced?b=2');
		loc.reload();
		assert.deepEqual(events, [
			['assign', 'https://example.org:8443/next'],
			['replace', 'https://example.org:8443/replaced?b=2'],
			['replace', 'https://example.org:8443/replaced?b=2'],
		]);
	} finally {
		await cleanup();
	}
});
