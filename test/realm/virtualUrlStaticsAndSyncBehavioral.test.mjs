import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w531-beh-'));
	const out = path.join(dir, 'web.mjs');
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

test('VirtualURL supports canParse/parse, default object URLs, and bidirectional searchParams sync', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const base = new mod.VirtualURL('https://app.example/dir/page');
		assert.equal(mod.VirtualURL.canParse('not a url'), false);
		assert.equal(mod.VirtualURL.canParse('/rel', base), true);
		assert.equal(mod.VirtualURL.parse('not a url'), null);

		const parsed = mod.VirtualURL.parse('/rel?a=1#h', base);
		assert.ok(parsed instanceof mod.VirtualURL);
		assert.equal(parsed.href, 'https://app.example/rel?a=1#h');
		assert.equal(parsed.toJSON(), parsed.toString());

		// Bidirectional sync between searchParams, search, and href.
		parsed.searchParams.set('b', '2');
		assert.equal(parsed.search, '?a=1&b=2');
		parsed.searchParams.delete('a');
		parsed.searchParams.delete('b');
		assert.equal(parsed.search, '');

		parsed.search = '?x=9';
		assert.equal(parsed.searchParams.get('x'), '9');
		parsed.href = 'https://user:pass@other.example:8443/p?y=3#end';
		assert.equal(parsed.username, 'user');
		assert.equal(parsed.password, 'pass');
		assert.equal(parsed.port, '8443');
		assert.equal(parsed.hostname, 'other.example');
		assert.equal(parsed.host, 'other.example:8443');
		assert.equal(parsed.pathname, '/p');
		assert.equal(parsed.hash, '#end');
		assert.equal(parsed.searchParams.get('x'), null);
		assert.equal(parsed.searchParams.get('y'), '3');

		// Static object URL lifecycle on default registry.
		const blob = new mod.VirtualBlob(['data'], { type: 'text/plain' });
		const blobUrl = mod.VirtualURL.createObjectURL(blob);
		assert.ok(blobUrl.startsWith('blob:null/'));
		assert.equal(mod.VirtualURL.resolveObjectURL(blobUrl), blob);
		mod.VirtualURL.revokeObjectURL(blobUrl);
		assert.equal(mod.VirtualURL.resolveObjectURL(blobUrl), null);
	} finally {
		await cleanup();
	}
});
