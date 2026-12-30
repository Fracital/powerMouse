import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-ch-evt-race-'));
	const outfile = path.join(dir, 'mod.mjs');
	await build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualChannelEventTarget skips listener removed during dispatch', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const hub = new mod.VirtualBroadcastChannelHub();
		const ch = new mod.VirtualBroadcastChannel('room', {
			origin: 'https://example.com',
			hub,
		});
		const called = [];
		const second = () => called.push('second');
		ch.addEventListener('message', () => {
			called.push('first');
			ch.removeEventListener('message', second);
		});
		ch.addEventListener('message', second);
		ch.dispatchEvent(new mod.VirtualMessageEvent('message', { data: 'hi' }));
		assert.deepEqual(called, ['first']);
	} finally {
		await cleanup();
	}
});
