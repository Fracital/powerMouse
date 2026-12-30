import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWp() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w357-beh-'));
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

test('virtualBtoa and virtualAtob round-trips, whitespace stripping, and InvalidCharacterError', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		assert.equal(wp.virtualBtoa(''), '');
		assert.equal(wp.virtualBtoa('f'), 'Zg==');
		assert.equal(wp.virtualBtoa('fo'), 'Zm8=');
		assert.equal(wp.virtualBtoa('foo'), 'Zm9v');
		assert.equal(wp.virtualBtoa('\x00\xff'), 'AP8=');

		assert.equal(wp.virtualAtob(''), '');
		assert.equal(wp.virtualAtob(' Zg==\t\n\r\f'), 'f');
		assert.equal(wp.virtualAtob('Zm8'), 'fo');
		assert.equal(wp.virtualAtob('Zm9v'), 'foo');
		assert.equal(wp.virtualAtob('AP8='), '\x00\xff');

		assert.throws(
			() => wp.virtualBtoa('\u0100'),
			(err) => err.name === 'InvalidCharacterError',
		);
		assert.throws(
			() => wp.virtualAtob('a'),
			(err) => err.name === 'InvalidCharacterError',
		);
		assert.throws(
			() => wp.virtualAtob('a=bc'),
			(err) => err.name === 'InvalidCharacterError',
		);
		assert.throws(
			() => wp.virtualAtob('!!!!'),
			(err) => err.name === 'InvalidCharacterError',
		);
	} finally {
		await cleanup();
	}
});

test('VirtualObjectURLRegistry create, resolve, revoke, clear, and TypeError guard', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		const reg = new wp.VirtualObjectURLRegistry('https://blob.example');
		assert.equal(reg.size, 0);
		assert.throws(() => reg.createObjectURL('not-a-blob'), TypeError);

		const b1 = new wp.VirtualBlob(['one'], { type: 'text/plain' });
		const b2 = new wp.VirtualBlob(['two'], { type: 'text/plain' });
		const u1 = reg.createObjectURL(b1);
		const u2 = reg.createObjectURL(b2);
		assert.equal(u1.startsWith('blob:https://blob.example/'), true);
		assert.notEqual(u1, u2);
		assert.equal(reg.size, 2);
		assert.equal(reg.resolve(u1), b1);
		assert.equal(reg.resolve(u2), b2);

		reg.revokeObjectURL(u1);
		assert.equal(reg.size, 1);
		assert.equal(reg.resolve(u1), null);

		reg.clear();
		assert.equal(reg.size, 0);
		assert.equal(reg.resolve(u2), null);
	} finally {
		await cleanup();
	}
});
