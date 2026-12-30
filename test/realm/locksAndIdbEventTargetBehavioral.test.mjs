import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadIdb() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualEvent,
				VirtualEventTarget,
				LockOriginRegistry,
				VirtualLockManager,
			} from './src/realm/mdnIndexedDbAndWorkers.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnIndexedDbAndWorkers.ts locks and EventTarget behavioral', () => {
	test('VirtualLockManager enforces reserved names, exclusive vs shared locks, ifAvailable, and origin isolation', async () => {
		const { LockOriginRegistry, VirtualLockManager } = await loadIdb();
		const registry = new LockOriginRegistry();
		const mgrA = new VirtualLockManager('https://a.example', {
			registry,
			clientId: 'c1',
		});
		const mgrB = new VirtualLockManager('https://b.example', {
			registry,
			clientId: 'c2',
		});

		await assert.rejects(
			() => mgrA.request('-reserved', () => 'nope'),
			(err) => err.name === 'NotSupportedError',
		);

		let releaseFirst;
		const firstHeld = new Promise((resolve) => {
			releaseFirst = resolve;
		});
		const order = [];
		const p1 = mgrA.request('res', async (lock) => {
			order.push(`start:${lock.mode}`);
			const unavailable = await mgrA.request(
				'res',
				{ ifAvailable: true },
				(l) => l,
			);
			assert.equal(unavailable, null);
			// Different origin is isolated.
			const bVal = await mgrB.request('res', (l) => l.name);
			assert.equal(bVal, 'res');
			await firstHeld;
			order.push('end:1');
		});
		const p2 = mgrA.request('res', { mode: 'shared' }, (lock) => {
			order.push(`shared:${lock.mode}`);
		});
		releaseFirst();
		await Promise.all([p1, p2]);
		assert.deepEqual(order, ['start:exclusive', 'end:1', 'shared:shared']);
	});

	test('VirtualEventTarget supports property handlers, once, handleEvent, removal, and defaultPrevented', async () => {
		const { VirtualEvent, VirtualEventTarget } = await loadIdb();
		const target = new VirtualEventTarget();
		const log = [];

		target.onok = (ev) => log.push(`prop:${ev.type}`);
		target.addEventListener('ok', () => log.push('once'), { once: true });
		const obj = {
			handleEvent(ev) {
				log.push(`obj:${ev.type}`);
				ev.preventDefault();
			},
		};
		target.addEventListener('ok', obj);

		assert.equal(
			target.dispatchEvent(new VirtualEvent('ok', { cancelable: true })),
			false,
		);
		target.removeEventListener('ok', obj);
		assert.equal(
			target.dispatchEvent(new VirtualEvent('ok', { cancelable: true })),
			true,
		);
		assert.deepEqual(log, ['prop:ok', 'once', 'obj:ok', 'prop:ok']);
	});
});
