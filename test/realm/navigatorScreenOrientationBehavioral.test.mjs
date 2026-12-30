import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWebPlatform() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w340-beh-'));
	const wpOut = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: wpOut,
		logLevel: 'silent',
	});
	const wp = await import(pathToFileURL(wpOut).href);
	return {
		wp,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualNavigator defaults, frozen languages, and sendBeacon routing', async () => {
	const { wp, cleanup } = await loadWebPlatform();
	try {
		const navDefault = new wp.VirtualNavigator();
		assert.equal(navDefault.appCodeName, 'Mozilla');
		assert.equal(navDefault.appVersion.startsWith('5.0'), true);
		assert.equal(Object.isFrozen(navDefault.languages), true);
		assert.deepEqual(navDefault.languages, ['en-US', 'en']);
		assert.equal(navDefault.sendBeacon('https://a.example/b', 'x'), true);

		const beacons = [];
		const callerLangs = ['ja', 'en'];
		const nav = new wp.VirtualNavigator({
			userAgent: 'CustomAgent/1.0',
			languages: callerLangs,
			onSendBeacon: (url, data) => {
				beacons.push([url, data]);
				return false;
			},
		});
		callerLangs.push('fr');
		assert.equal(nav.appVersion, 'CustomAgent/1.0');
		assert.deepEqual(nav.languages, ['ja', 'en']);

		const targetUrl = new wp.VirtualURL('https://app.example/log');
		assert.equal(nav.sendBeacon(targetUrl, 'payload'), false);
		assert.equal(nav.sendBeacon('/rel', 'p2'), false);
		assert.deepEqual(beacons, [
			['https://app.example/log', 'payload'],
			['/rel', 'p2'],
		]);
	} finally {
		await cleanup();
	}
});

test('VirtualScreen and VirtualScreenOrientation defaults, lock angles, change events, and errors', async () => {
	const { wp, cleanup } = await loadWebPlatform();
	try {
		const land = new wp.VirtualScreen();
		assert.equal(land.width, 1920);
		assert.equal(land.height, 1080);
		assert.equal(land.availHeight, 1040);
		assert.equal(land.pixelDepth, 24);
		assert.equal(land.orientation.type, 'landscape-primary');
		assert.equal(land.orientation.angle, 0);

		const port = new wp.VirtualScreen({ width: 390, height: 844 });
		assert.equal(port.orientation.type, 'portrait-primary');

		const tiny = new wp.VirtualScreen({ height: 20 });
		assert.equal(tiny.availHeight, 0);

		const changes = [];
		land.orientation.onchange = (ev) => changes.push(['prop', ev.type]);
		land.orientation.addEventListener('change', (ev) =>
			changes.push(['listener', ev.type]),
		);

		await land.orientation.lock('portrait-primary');
		assert.equal(land.orientation.type, 'portrait-primary');
		assert.equal(land.orientation.angle, 90);

		await land.orientation.lock('landscape-secondary');
		assert.equal(land.orientation.angle, 180);

		await land.orientation.lock('portrait-secondary');
		assert.equal(land.orientation.angle, 270);

		assert.equal(changes.length, 6);

		// generic orientation locks are no-ops and do not emit change
		const beforeGeneric = changes.length;
		await land.orientation.lock('any');
		await land.orientation.lock('natural');
		await land.orientation.lock('landscape');
		await land.orientation.lock('portrait');
		assert.equal(changes.length, beforeGeneric);

		await assert.rejects(
			() => land.orientation.lock('upside-down-invalid'),
			(err) => err.name === 'NotSupportedError',
		);

		// unlock is a safe no-op
		land.orientation.unlock();
	} finally {
		await cleanup();
	}
});

test('VirtualDOMException and virtualReportError sink behavior', async () => {
	const { wp, cleanup } = await loadWebPlatform();
	try {
		const domErr = new wp.VirtualDOMException('bad op', 'InvalidStateError');
		assert.equal(domErr instanceof Error, true);
		assert.equal(domErr.name, 'InvalidStateError');
		assert.equal(domErr.message, 'bad op');

		// no sink is a safe no-op
		wp.virtualReportError(domErr);

		const seen = [];
		const report = wp.createVirtualReportError((err) => seen.push(err));
		report(domErr);
		wp.virtualReportError('second', (err) => seen.push(err));
		assert.deepEqual(seen, [domErr, 'second']);
	} finally {
		await cleanup();
	}
});
