import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w528-beh-'));
	const out = path.join(dir, 'web.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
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

test('VirtualNavigator derives appVersion, freezes languages copy, and handles sendBeacon targets', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualNavigator(null);
		assert.ok(def.userAgent.startsWith('Mozilla/'));
		assert.equal(def.appVersion, def.userAgent.slice('Mozilla/'.length));
		assert.ok(Object.isFrozen(def.languages));
		assert.deepEqual(def.languages, ['en-US', 'en']);
		assert.equal(def.sendBeacon('https://a.example/b'), true);

		const inputLangs = ['fr-FR', 'en'];
		const beacons = [];
		const custom = new mod.VirtualNavigator({
			userAgent: 'CustomAgent/1.0',
			languages: inputLangs,
			onSendBeacon: (url, data) => {
				beacons.push([url, data]);
				return false;
			},
		});
		inputLangs.push('de-DE');
		assert.equal(custom.appVersion, 'CustomAgent/1.0');
		assert.deepEqual(custom.languages, ['fr-FR', 'en']);
		assert.ok(Object.isFrozen(custom.languages));

		const vUrl = new mod.VirtualURL('/v', 'https://app.example/');
		const nUrl = new URL('https://app.example/n');
		assert.equal(custom.sendBeacon(vUrl, 'p1'), false);
		assert.equal(custom.sendBeacon(nUrl, 'p2'), false);
		assert.equal(custom.sendBeacon('https://app.example/s'), false);
		assert.deepEqual(beacons, [
			['https://app.example/v', 'p1'],
			['https://app.example/n', 'p2'],
			['https://app.example/s', undefined],
		]);
	} finally {
		await cleanup();
	}
});

test('VirtualScreen computes defaults, clamps availHeight, mirrors pixelDepth, and infers orientation', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualScreen(null);
		assert.equal(def.width, 1920);
		assert.equal(def.height, 1080);
		assert.equal(def.availHeight, 1040);
		assert.equal(def.colorDepth, 24);
		assert.equal(def.pixelDepth, 24);
		assert.equal(def.orientation.type, 'landscape-primary');

		const portrait = new mod.VirtualScreen({
			width: 390,
			height: 30,
			colorDepth: 32,
		});
		assert.equal(portrait.availHeight, 0);
		assert.equal(portrait.pixelDepth, 32);
		assert.equal(portrait.orientation.type, 'landscape-primary');

		const tall = new mod.VirtualScreen({ width: 390, height: 844 });
		assert.equal(tall.orientation.type, 'portrait-primary');
	} finally {
		await cleanup();
	}
});
