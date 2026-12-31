import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w422-beh-'));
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

test('VirtualNavigator derives appVersion, freezes languages, and routes sendBeacon', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const beacons = [];
		const nav = new mod.VirtualNavigator({
			userAgent: 'Mozilla/5.0 TestAgent',
			language: 'fr-FR',
			languages: ['fr-FR', 'en-US'],
			hardwareConcurrency: 8,
			onSendBeacon: (url, data) => {
				beacons.push([url, data]);
				return false;
			},
		});
		assert.equal(nav.appVersion, '5.0 TestAgent');
		assert.deepEqual(nav.languages, ['fr-FR', 'en-US']);
		assert.equal(Object.isFrozen(nav.languages), true);
		assert.equal(nav.hardwareConcurrency, 8);
		assert.equal(nav.webdriver, false);

		const u = new mod.VirtualURL('https://beacon.example/hit');
		assert.equal(nav.sendBeacon(u, 'payload'), false);
		assert.deepEqual(beacons, [['https://beacon.example/hit', 'payload']]);

		const defaultNav = new mod.VirtualNavigator({ userAgent: 'CustomUA/1.0' });
		assert.equal(defaultNav.appVersion, 'CustomUA/1.0');
		assert.equal(defaultNav.sendBeacon('https://beacon.example/ok'), true);
	} finally {
		await cleanup();
	}
});

test('VirtualConsole emits entries for levels, assert, count/countReset, and clear', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const entries = [];
		const con = new mod.VirtualConsole({
			onEntry: (entry) => entries.push(entry),
			now: () => 1234,
		});
		con.log('a', 1);
		con.info('b');
		con.warn('c');
		con.error('d');
		con.debug('e');
		con.assert(true, 'should not log');
		con.assert(false, 'boom');
		con.count('hit');
		con.count('hit');
		con.countReset('hit');
		con.count('hit');
		con.clear();

		const methods = entries.map((e) => e.method);
		assert.ok(methods.includes('log'));
		assert.ok(methods.includes('info'));
		assert.ok(methods.includes('warn'));
		assert.ok(methods.includes('error'));
		assert.ok(methods.includes('debug'));
		assert.ok(methods.includes('clear'));
		assert.ok(entries.every((e) => e.timestamp === 1234));
		assert.ok(
			entries.some(
				(e) => e.method === 'assert' && String(e.args[0]).includes('boom'),
			),
		);
		const counts = entries
			.filter((e) => e.method === 'count')
			.map((e) => e.count);
		assert.deepEqual(counts, [1, 2, 1]);
	} finally {
		await cleanup();
	}
});
