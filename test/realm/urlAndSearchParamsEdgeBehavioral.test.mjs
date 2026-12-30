import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWp() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w361-beh-'));
	const out = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const wp = await import(pathToFileURL(out).href);
	return {
		wp,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualURLSearchParams parsing, plus-space decoding, sort stability, and mutation', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		const sp = new wp.VirtualURLSearchParams('?b=2&a=hello+world&b=1&a=z');
		assert.equal(sp.get('a'), 'hello world');
		assert.deepEqual(sp.getAll('b'), ['2', '1']);
		assert.equal(sp.has('a'), true);
		assert.equal(sp.has('missing'), false);

		sp.sort();
		assert.equal(sp.toString(), 'a=hello+world&a=z&b=2&b=1');

		sp.set('b', 'only');
		assert.deepEqual(sp.getAll('b'), ['only']);
		sp.delete('a');
		assert.equal(sp.toString(), 'b=only');
		sp.append('c', '1');
		assert.equal(sp.toString(), 'b=only&c=1');
	} finally {
		await cleanup();
	}
});

test('VirtualURL resolution, searchParams live sync, canParse, and invalid URL TypeError', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		const u = new wp.VirtualURL(
			'/path?x=1#frag',
			'https://u.example:8443/base',
		);
		assert.equal(u.href, 'https://u.example:8443/path?x=1#frag');
		assert.equal(u.origin, 'https://u.example:8443');
		assert.equal(u.pathname, '/path');
		assert.equal(u.searchParams.get('x'), '1');

		u.searchParams.set('y', '2');
		assert.equal(u.search, '?x=1&y=2');
		u.search = '?z=9';
		assert.equal(u.searchParams.get('z'), '9');
		assert.equal(u.searchParams.has('x'), false);

		assert.equal(wp.VirtualURL.canParse('/rel', 'https://u.example'), true);
		assert.equal(wp.VirtualURL.canParse('http://[::1'), false);
		assert.throws(() => new wp.VirtualURL('not-a-url'), TypeError);
	} finally {
		await cleanup();
	}
});
