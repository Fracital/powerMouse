import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w429-beh-'));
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

test('virtualBtoa/virtualAtob enforce Latin-1 and base64 errors', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.equal(mod.virtualBtoa('Man'), 'TWFu');
		assert.equal(mod.virtualAtob('TWFu'), 'Man');
		assert.equal(mod.virtualAtob(' T\tW\nF\ru '), 'Man');
		assert.equal(mod.virtualAtob('YQ'), 'a');

		assert.throws(
			() => mod.virtualBtoa('\u0100'),
			(err) => err.name === 'InvalidCharacterError',
		);
		assert.throws(
			() => mod.virtualAtob('abcde'),
			(err) => err.name === 'InvalidCharacterError',
		);
		assert.throws(
			() => mod.virtualAtob('!!!='),
			(err) => err.name === 'InvalidCharacterError',
		);
	} finally {
		await cleanup();
	}
});

test('VirtualObjectURLRegistry creates/revokes URLs and VirtualURLSearchParams sorts/deletes', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const reg = new mod.VirtualObjectURLRegistry('https://app.example');
		const blob = new mod.VirtualBlob(['data'], { type: 'text/plain' });
		const url = reg.createObjectURL(blob);
		assert.ok(url.startsWith('blob:https://app.example/'));
		assert.equal(reg.resolve(url), blob);
		reg.revokeObjectURL(url);
		assert.equal(reg.resolve(url), null);

		const params = new mod.VirtualURLSearchParams('?b=2&a=3&a=1');
		params.sort();
		assert.equal(params.toString(), 'a=3&a=1&b=2');
		assert.equal(params.has('a', '3'), true);
		assert.equal(params.has('a', '9'), false);
		params.delete('a', '3');
		assert.deepEqual(params.getAll('a'), ['1']);
		params.set('b', '20');
		assert.equal(params.toString(), 'a=1&b=20');
	} finally {
		await cleanup();
	}
});
