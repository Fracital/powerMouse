import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w493-beh-'));
	const out = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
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

test('createVirtualURLClass isolates registries and VirtualURL syncs searchParams', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const a = mod.createVirtualURLClass('https://a.example');
		const b = mod.createVirtualURLClass('https://b.example');
		const blob = new mod.VirtualBlob(['data'], { type: 'text/plain' });

		const objUrl = a.URL.createObjectURL(blob);
		assert.ok(objUrl.startsWith('blob:https://a.example/'));
		assert.equal(a.URL.resolveObjectURL(objUrl), blob);
		assert.equal(b.URL.resolveObjectURL(objUrl), null);

		b.URL.revokeObjectURL(objUrl);
		assert.equal(a.URL.resolveObjectURL(objUrl), blob);

		a.URL.revokeObjectURL(objUrl);
		assert.equal(a.URL.resolveObjectURL(objUrl), null);

		const u = new a.URL('/path?x=1#top', 'https://a.example');
		assert.equal(u.searchParams.get('x'), '1');
		u.searchParams.append('y', '2');
		assert.equal(u.search, '?x=1&y=2');
		assert.equal(u.hash, '#top');
		assert.equal(u.toString(), 'https://a.example/path?x=1&y=2#top');
		assert.equal(u.toJSON(), u.toString());

		u.search = '?z=9';
		assert.equal(u.searchParams.get('x'), null);
		assert.equal(u.searchParams.get('z'), '9');
	} finally {
		await cleanup();
	}
});
