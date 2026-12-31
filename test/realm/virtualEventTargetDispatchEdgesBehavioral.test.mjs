import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w578-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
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

test('VirtualEventTarget handles once, dedupe, handleEvent, removal during dispatch, and preventDefault', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const target = new mod.VirtualEventTarget();
		const order = [];

		// null listeners are safe no-ops
		target.addEventListener('ping', null);
		target.removeEventListener('ping', null);

		target.onping = (ev) => {
			order.push(['prop', ev.target === target, ev.currentTarget === target]);
		};

		const onceFn = () => {
			order.push('once');
		};
		const remover = () => {
			order.push('remover');
			target.removeEventListener('ping', removed);
		};
		const removed = () => {
			order.push('removed');
		};
		const objListener = {
			handleEvent(ev) {
				order.push(['obj', this === objListener, ev.type]);
				ev.preventDefault();
			},
		};

		target.addEventListener('ping', onceFn, { once: true });
		target.addEventListener('ping', onceFn, { once: false }); // deduped
		target.addEventListener('ping', remover);
		target.addEventListener('ping', removed);
		target.addEventListener('ping', objListener);

		// non-cancelable event ignores preventDefault()
		const nonCancel = new mod.VirtualEvent('ping');
		assert.equal(nonCancel.cancelable, false);
		assert.equal(nonCancel.isTrusted, true);
		assert.equal(target.dispatchEvent(nonCancel), true);
		assert.equal(nonCancel.defaultPrevented, false);
		assert.deepEqual(order, [
			['prop', true, true],
			'once',
			'remover',
			['obj', true, 'ping'],
		]);

		// cancelable event respects preventDefault(); onceFn is gone
		order.length = 0;
		const cancelEv = new mod.VirtualEvent('ping', {
			bubbles: true,
			cancelable: true,
			isTrusted: false,
		});
		assert.equal(cancelEv.bubbles, true);
		assert.equal(cancelEv.isTrusted, false);
		assert.equal(target.dispatchEvent(cancelEv), false);
		assert.equal(cancelEv.defaultPrevented, true);
		assert.deepEqual(order, [
			['prop', true, true],
			'remover',
			['obj', true, 'ping'],
		]);
	} finally {
		await cleanup();
	}
});
