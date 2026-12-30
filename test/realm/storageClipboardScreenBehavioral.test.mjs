import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualBlob,
				VirtualURL,
				VirtualStorageManager,
				VirtualClipboard,
				VirtualNavigator,
				VirtualScreenOrientation,
				VirtualScreen,
			} from './src/realm/mdnWebPlatform.ts';`,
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

describe('src/realm/mdnWebPlatform.ts storage, clipboard, navigator, and screen behavioral', () => {
	test('VirtualStorageManager and VirtualClipboard handle estimates, persistence, text, and blob items', async () => {
		const { VirtualBlob, VirtualStorageManager, VirtualClipboard } =
			await loadWebPlatform();

		let dynamicUsage = 1024;
		const denied = new VirtualStorageManager({
			quota: 4096,
			usage: () => dynamicUsage,
			allowPersist: false,
		});
		assert.deepEqual(await denied.estimate(), { quota: 4096, usage: 1024 });
		dynamicUsage = 2048;
		assert.deepEqual(await denied.estimate(), { quota: 4096, usage: 2048 });
		assert.equal(await denied.persisted(), false);
		assert.equal(await denied.persist(), false);

		const allowed = new VirtualStorageManager({ allowPersist: true });
		assert.equal(await allowed.persist(), true);
		assert.equal(await allowed.persisted(), true);

		const cb = new VirtualClipboard();
		assert.equal(await cb.readText(), '');
		assert.deepEqual(await cb.read(), []);
		await cb.writeText('hello');
		assert.equal(await cb.readText(), 'hello');
		const blobs = await cb.read();
		assert.equal(blobs.length, 1);
		assert.equal(blobs[0].type, 'text/plain');
		assert.equal(await blobs[0].text(), 'hello');

		await cb.write([
			new VirtualBlob(['foo'], { type: 'text/plain' }),
			'-bar-',
			42,
		]);
		assert.equal(await cb.readText(), 'foo-bar-42');
	});

	test('VirtualNavigator, VirtualScreen, and VirtualScreenOrientation handle defaults, beacons, and lock events', async () => {
		const { VirtualURL, VirtualNavigator, VirtualScreen } =
			await loadWebPlatform();

		const beacons = [];
		const nav = new VirtualNavigator({
			language: 'en-GB',
			hardwareConcurrency: 8,
			onSendBeacon: (url, data) => {
				beacons.push({ url, data });
				return true;
			},
		});
		assert.equal(nav.language, 'en-GB');
		assert.deepEqual(nav.languages, ['en-GB', 'en']);
		assert.equal(Object.isFrozen(nav.languages), true);
		assert.equal(nav.hardwareConcurrency, 8);
		assert.equal(nav.appVersion, nav.userAgent.slice('Mozilla/'.length));
		assert.equal(
			nav.sendBeacon(new VirtualURL('https://example.com/b'), 'ok'),
			true,
		);
		assert.deepEqual(beacons, [{ url: 'https://example.com/b', data: 'ok' }]);

		const portraitScreen = new VirtualScreen({ width: 390, height: 844 });
		assert.equal(portraitScreen.availHeight, 804);
		assert.equal(portraitScreen.orientation.type, 'portrait-primary');

		const changes = [];
		portraitScreen.orientation.addEventListener('change', (ev) => {
			changes.push(ev.type);
		});
		await portraitScreen.orientation.lock('landscape-secondary');
		assert.equal(portraitScreen.orientation.type, 'landscape-secondary');
		assert.equal(portraitScreen.orientation.angle, 180);
		assert.deepEqual(changes, ['change']);

		await portraitScreen.orientation.lock('any');
		assert.equal(portraitScreen.orientation.type, 'landscape-secondary');
		await assert.rejects(
			() => portraitScreen.orientation.lock('invalid-dir'),
			(err) => err.name === 'NotSupportedError',
		);
		portraitScreen.orientation.unlock();
	});
});
