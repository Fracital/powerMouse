import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod(entry) {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-evt-port-race-'));
	const outfile = path.join(dir, 'mod.mjs');
	await build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualEventTarget skips listener removed during dispatch', async () => {
	const { mod, cleanup } = await loadMod('src/realm/mdnIndexedDbAndWorkers.ts');
	try {
		const target = new mod.VirtualEventTarget();
		const called = [];
		const second = () => called.push('second');
		target.addEventListener('ping', () => {
			called.push('first');
			target.removeEventListener('ping', second);
		});
		target.addEventListener('ping', second);
		target.dispatchEvent(new mod.VirtualEvent('ping'));
		assert.deepEqual(called, ['first']);
	} finally {
		await cleanup();
	}
});

test('VirtualMessagePort.start stops delivering queued events after close()', async () => {
	const { mod, cleanup } = await loadMod('src/realm/mdnIndexedDbAndWorkers.ts');
	try {
		const port = new mod.VirtualMessagePort();
		const seen = [];
		port.addEventListener('message', (ev) => {
			seen.push(ev.data);
			port.close();
		});
		port._receive(new mod.VirtualMessageEvent('message', { data: 1 }));
		port._receive(new mod.VirtualMessageEvent('message', { data: 2 }));
		port.start();
		assert.deepEqual(seen, [1]);
	} finally {
		await cleanup();
	}
});

test('VirtualBroadcastChannel._deliverBroadcast ignores closed channel', async () => {
	const { mod, cleanup } = await loadMod('src/realm/mdnStreamsCrypto.ts');
	try {
		const hub = new mod.VirtualBroadcastChannelHub();
		const ch = new mod.VirtualBroadcastChannel('room', {
			origin: 'https://example.com',
			hub,
		});
		let seen = 0;
		ch.onmessage = () => {
			seen += 1;
		};
		ch.close();
		ch._deliverBroadcast(new mod.VirtualMessageEvent('message', { data: 1 }));
		assert.equal(seen, 0);
	} finally {
		await cleanup();
	}
});
