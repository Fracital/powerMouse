import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w430-beh-'));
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

test('VirtualDOMException maps standard names to legacy codes', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const cases = [
			['IndexSizeError', 1],
			['InvalidCharacterError', 5],
			['NotSupportedError', 9],
			['InvalidStateError', 11],
			['SyntaxError', 12],
			['SecurityError', 18],
			['NetworkError', 19],
			['AbortError', 20],
			['DataCloneError', 25],
			['CustomUnknownError', 0],
		];
		for (const [name, expectedCode] of cases) {
			const ex = new mod.VirtualDOMException(`msg-${name}`, name);
			assert.ok(ex instanceof Error);
			assert.equal(ex.name, name);
			assert.equal(ex.message, `msg-${name}`);
			assert.equal(ex.code, expectedCode);
		}
		const def = new mod.VirtualDOMException();
		assert.equal(def.name, 'Error');
		assert.equal(def.message, '');
		assert.equal(def.code, 0);
	} finally {
		await cleanup();
	}
});

test('createVirtualURLClass resolves relative URLs and mutates components', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const { URL: ScopedURL } = mod.createVirtualURLClass('https://app.example');
		const u = new ScopedURL('/dir/page?x=1#top', 'https://app.example');
		assert.equal(u.href, 'https://app.example/dir/page?x=1#top');
		assert.equal(u.origin, 'https://app.example');
		assert.equal(u.pathname, '/dir/page');
		assert.equal(u.search, '?x=1');
		assert.equal(u.hash, '#top');

		u.pathname = '/other';
		u.searchParams.set('y', '2');
		u.hash = 'bottom';
		assert.equal(u.href, 'https://app.example/other?x=1&y=2#bottom');
		assert.equal(u.toJSON(), u.href);

		assert.throws(() => new ScopedURL('http://[::1'), TypeError);
	} finally {
		await cleanup();
	}
});
