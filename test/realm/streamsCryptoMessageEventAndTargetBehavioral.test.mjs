import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w595-beh-'));
	const out = path.join(dir, 'sc.mjs');
	await build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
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

test('VirtualMessageEvent defaults and freezes ports; channel target supports once, dedupe, and handleEvent', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const defEv = new mod.VirtualMessageEvent('message', null);
		assert.equal(defEv.type, 'message');
		assert.equal(defEv.origin, '');
		assert.equal(defEv.lastEventId, '');
		assert.equal(defEv.source, null);
		assert.deepEqual(defEv.ports, []);
		assert.equal(Object.isFrozen(defEv.ports), true);
		assert.equal(typeof defEv.timeStamp, 'number');

		const ch = new mod.VirtualMessageChannel();
		const ports = [ch.port1];
		const ev = new mod.VirtualMessageEvent('message', {
			data: 42,
			origin: 'https://o.example',
			lastEventId: 'e-1',
			source: ch.port2,
			ports,
		});
		ports.length = 0;
		assert.equal(ev.ports.length, 1);
		assert.equal(ev.ports[0], ch.port1);
		assert.equal(ev.origin, 'https://o.example');
		assert.equal(ev.lastEventId, 'e-1');
		assert.equal(ev.source, ch.port2);

		const seen = [];
		const target = ch.port1;
		target.addEventListener('message', null);
		target.removeEventListener('message', null);

		const onceFn = (e) => {
			seen.push(['once', e.target === target, e.currentTarget === target]);
		};
		const objListener = {
			handleEvent(e) {
				seen.push(['obj', this === objListener, e.data]);
			},
		};
		target.addEventListener('message', onceFn, { once: true });
		target.addEventListener('message', onceFn, { once: false });
		target.addEventListener('message', objListener);

		target.dispatchEvent(ev);
		target.dispatchEvent(new mod.VirtualMessageEvent('message', { data: 99 }));
		assert.deepEqual(seen, [
			['once', true, true],
			['obj', true, 42],
			['obj', true, 99],
		]);

		target.removeEventListener('message', objListener);
		target.dispatchEvent(new mod.VirtualMessageEvent('message', { data: 100 }));
		assert.equal(seen.length, 3);
	} finally {
		await cleanup();
	}
});
