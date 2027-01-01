import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadWave3() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDataTransfer,
					VirtualReportingHub,
					VirtualReportingObserver,
					VirtualReport,
					VirtualReportBody,
					VirtualWakeLock,
				} from './src/realm/mdnWave3Platform.ts';
				export { VirtualFile } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const w3 = await loadWave3();

describe('mdnWave3Platform DataTransfer, ReportingObserver, and WakeLock edges', () => {
	test('VirtualDataTransfer normalizes text/url aliases, manages files, and rejects duplicate string kind', () => {
		const dt = new w3.VirtualDataTransfer();
		dt.setData('TEXT', 'hello');
		assert.equal(dt.getData('text/plain'), 'hello');
		assert.equal(dt.getData('text'), 'hello');

		dt.setData('URL', 'https://example.test/\n# comment\nhttps://b.test/');
		assert.equal(
			dt.getData('text/uri-list'),
			'https://example.test/\n# comment\nhttps://b.test/',
		);
		assert.equal(dt.getData('url'), 'https://example.test/');

		assert.throws(
			() => dt.items.add('dup', 'text/plain'),
			(err) => err.name === 'NotSupportedError',
		);

		const file = new w3.VirtualFile(['abc'], 'note.txt', {
			type: 'text/plain',
		});
		dt.items.add(file);
		assert.equal(dt.files.length, 1);
		assert.equal(dt.files.item(0).name, 'note.txt');

		dt.clearData('text');
		assert.equal(dt.getData('text/plain'), '');
		assert.ok(dt.getData('text/uri-list').length > 0);
		dt.clearData();
		assert.equal(dt.getData('text/uri-list'), '');
	});

	test('VirtualReportingHub filters by type, replays buffered reports, drains takeRecords, and disconnects', async () => {
		const hub = new w3.VirtualReportingHub();
		const r1 = new w3.VirtualReport(
			'deprecation',
			'https://app.test/a',
			new w3.VirtualReportBody({ id: 'old' }),
		);
		const r2 = new w3.VirtualReport(
			'intervention',
			'https://app.test/b',
			new w3.VirtualReportBody({ id: 'int' }),
		);
		hub.emit(r1);
		hub.emit(r2);

		const seen = [];
		const obs = new w3.VirtualReportingObserver(
			(reports) => {
				for (const r of reports) seen.push(r.type);
			},
			{ types: ['deprecation'], buffered: true },
			hub,
		);
		obs.observe();
		const taken = obs.takeRecords();
		assert.equal(taken.length, 1);
		assert.equal(taken[0].type, 'deprecation');
		assert.deepEqual(obs.takeRecords(), []);

		obs.disconnect();
		hub.emit(
			new w3.VirtualReport(
				'deprecation',
				'https://app.test/c',
				new w3.VirtualReportBody({ id: 'after' }),
			),
		);
		await new Promise((r) => setImmediate(r));
		assert.deepEqual(seen, []);
	});

	test('VirtualWakeLock rejects unknown types with TypeError, gates allowed state, and emits release once', async () => {
		const wl = new w3.VirtualWakeLock();
		await assert.rejects(() => wl.request('invalid'), TypeError);

		wl.setAllowed(false);
		await assert.rejects(
			() => wl.request('screen'),
			(err) => err.name === 'NotAllowedError',
		);
		wl.setAllowed(true);

		const sentinel = await wl.request('screen');
		assert.equal(sentinel.type, 'screen');
		assert.equal(sentinel.released, false);
		assert.equal(wl.activeCount, 1);

		let releases = 0;
		sentinel.addEventListener('release', () => {
			releases++;
		});
		await sentinel.release();
		await sentinel.release();
		assert.equal(sentinel.released, true);
		assert.equal(wl.activeCount, 0);
		assert.equal(releases, 1);

		await wl.request('screen');
		assert.equal(wl.activeCount, 1);
		await wl.releaseAll();
		assert.equal(wl.activeCount, 0);
	});
});
