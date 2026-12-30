import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadW3() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w373-beh-'));
	const out = path.join(dir, 'w3.mjs');
	await build({
		entryPoints: ['src/realm/mdnWave3Platform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const w3 = await import(pathToFileURL(out).href);
	return {
		w3,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualGeolocationPosition, VirtualGeolocation getCurrentPosition, watchPosition, and clearWatch', async () => {
	const { w3, cleanup } = await loadW3();
	try {
		const geo = new w3.VirtualGeolocation({
			permission: 'granted',
			position: { latitude: 37.7749, longitude: -122.4194, accuracy: 12 },
		});
		const pos = await new Promise((resolve, reject) => {
			geo.getCurrentPosition(resolve, reject);
		});
		assert.equal(pos.coords.latitude, 37.7749);
		assert.equal(pos.coords.longitude, -122.4194);
		assert.equal(pos.coords.accuracy, 12);
		assert.equal(typeof pos.toJSON().timestamp, 'number');

		const watchId = geo.watchPosition(() => {});
		assert.equal(typeof watchId, 'number');
		geo.clearWatch(watchId);

		const denied = new w3.VirtualGeolocation({ permission: 'denied' });
		const err = await new Promise((resolve) => {
			denied.getCurrentPosition(
				() => resolve(null),
				(e) => resolve(e),
			);
		});
		assert.equal(err.code, 1);
	} finally {
		await cleanup();
	}
});

test('VirtualNotification metadata, close event, and requestPermission', async () => {
	const { w3, cleanup } = await loadW3();
	try {
		const Notification = w3.createNotificationClass('granted');
		assert.equal(Notification.permission, 'granted');
		assert.equal(await Notification.requestPermission(), 'granted');

		const n = new Notification('Hello', {
			body: 'World',
			tag: 't1',
			silent: true,
		});
		assert.equal(n.title, 'Hello');
		assert.equal(n.body, 'World');
		assert.equal(n.tag, 't1');
		assert.equal(n.silent, true);

		let closed = 0;
		n.addEventListener('close', () => {
			closed++;
		});
		n.close();
		n.close(); // idempotent
		assert.equal(closed, 1);
	} finally {
		await cleanup();
	}
});
