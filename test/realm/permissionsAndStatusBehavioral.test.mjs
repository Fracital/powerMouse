import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w458-beh-'));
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

test('VirtualPermissionStatus dispatches change only on state transitions', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const status = new mod.VirtualPermissionStatus('camera', 'prompt');
		assert.equal(status.name, 'camera');
		assert.equal(status.state, 'prompt');

		let changes = 0;
		status.addEventListener('change', () => {
			changes += 1;
		});

		status._updateState('prompt');
		assert.equal(changes, 0);

		status._updateState('granted');
		assert.equal(status.state, 'granted');
		assert.equal(changes, 1);

		status._updateState('granted');
		assert.equal(changes, 1);

		status._updateState('denied');
		assert.equal(status.state, 'denied');
		assert.equal(changes, 2);
	} finally {
		await cleanup();
	}
});

test('VirtualPermissions handles query/request/requestAll, guards, and live notifications', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const perms = new mod.VirtualPermissions('https://app.example/path', {
			initialStates: { geolocation: 'granted' },
			defaultState: 'prompt',
		});
		assert.equal(perms.origin, 'https://app.example');

		await assert.rejects(() => perms.query(null), TypeError);
		await assert.rejects(() => perms.query({ name: '' }), TypeError);
		await assert.rejects(() => perms.query({ name: 42 }), TypeError);

		const geo = await perms.query({ name: 'geolocation' });
		const cam1 = await perms.request({ name: 'camera' });
		const [cam2, mic] = await perms.requestAll([
			{ name: 'camera' },
			{ name: 'microphone' },
		]);

		assert.equal(geo.state, 'granted');
		assert.equal(cam1.state, 'prompt');
		assert.equal(cam2.state, 'prompt');
		assert.equal(mic.state, 'prompt');

		const log = [];
		geo.addEventListener('change', () => log.push('geo:' + geo.state));
		cam1.addEventListener('change', () => log.push('cam1:' + cam1.state));
		cam2.addEventListener('change', () => log.push('cam2:' + cam2.state));
		mic.addEventListener('change', () => log.push('mic:' + mic.state));

		perms.setPermission('camera', 'granted');
		assert.deepEqual(log, ['cam1:granted', 'cam2:granted']);
		assert.equal(geo.state, 'granted');
		assert.equal(mic.state, 'prompt');

		perms.setPermission('camera', 'granted');
		assert.deepEqual(log, ['cam1:granted', 'cam2:granted']);
	} finally {
		await cleanup();
	}
});
