import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w566-beh-'));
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

test('VirtualPermissions validates descriptors, resolves defaults, and notifies live PermissionStatus changes', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const perms = new mod.VirtualPermissions('https://app.example/', {
			initialStates: { notifications: 'granted' },
			defaultState: 'prompt',
		});

		await assert.rejects(() => perms.query(null), TypeError);
		await assert.rejects(() => perms.query({}), TypeError);
		await assert.rejects(() => perms.query({ name: '' }), TypeError);

		const [notif, geo] = await perms.requestAll([
			{ name: 'notifications' },
			{ name: 'geolocation' },
		]);
		const geo2 = await perms.request({ name: 'geolocation' });
		assert.equal(notif.state, 'granted');
		assert.equal(geo.state, 'prompt');
		assert.equal(geo2.state, 'prompt');

		const seen = [];
		geo.onchange = () => seen.push(['prop', geo.state]);
		geo.addEventListener('change', () => seen.push(['listener', geo.state]));
		geo2.addEventListener('change', () => seen.push(['geo2', geo2.state]));

		// Same-state update is a no-op.
		perms.setPermission('geolocation', 'prompt');
		assert.equal(seen.length, 0);

		perms.setPermission('geolocation', 'denied');
		assert.equal(geo.state, 'denied');
		assert.equal(geo2.state, 'denied');
		assert.deepEqual(seen, [
			['prop', 'denied'],
			['listener', 'denied'],
			['geo2', 'denied'],
		]);

		// Future queries observe the updated state.
		const geo3 = await perms.query({ name: 'geolocation' });
		assert.equal(geo3.state, 'denied');
	} finally {
		await cleanup();
	}
});
