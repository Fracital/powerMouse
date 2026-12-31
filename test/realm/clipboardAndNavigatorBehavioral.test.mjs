import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w485-beh-'));
	const out = path.join(dir, 'wp.mjs');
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

test('VirtualClipboard reads/writes text and VirtualBlob items', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const clip = new mod.VirtualClipboard();
		assert.equal(await clip.readText(), '');
		assert.deepEqual(await clip.read(), []);

		await clip.writeText('hello');
		assert.equal(await clip.readText(), 'hello');
		const blobs = await clip.read();
		assert.equal(blobs.length, 1);
		assert.equal(blobs[0].type, 'text/plain');
		assert.equal(await blobs[0].text(), 'hello');

		await clip.write([
			new mod.VirtualBlob(['a', 'b'], { type: 'text/plain' }),
			'-c',
		]);
		assert.equal(await clip.readText(), 'ab-c');
	} finally {
		await cleanup();
	}
});

test('VirtualNavigator defaults, appVersion, frozen languages, and sendBeacon', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualNavigator(null);
		assert.equal(def.appVersion.startsWith('5.0 '), true);
		assert.equal(def.language, 'en-US');
		assert.deepEqual(def.languages, ['en-US', 'en']);
		assert.equal(Object.isFrozen(def.languages), true);
		assert.equal(def.sendBeacon('https://a.example/ping', 'ok'), true);

		const langs = ['fr-FR', 'fr'];
		const beacons = [];
		const custom = new mod.VirtualNavigator({
			userAgent: 'CustomUA/1.0',
			languages: langs,
			onSendBeacon: (url, data) => {
				beacons.push([url, data]);
				return false;
			},
		});
		langs.push('de');
		assert.equal(custom.appVersion, 'CustomUA/1.0');
		assert.deepEqual(custom.languages, ['fr-FR', 'fr']);

		const vurl = new mod.VirtualURL('https://b.example/log');
		assert.equal(custom.sendBeacon(vurl, 'body'), false);
		assert.deepEqual(beacons, [['https://b.example/log', 'body']]);
	} finally {
		await cleanup();
	}
});
