import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w522-beh-'));
	const out = path.join(dir, 'realm.mjs');
	await build({
		entryPoints: ['src/realm/StompRealm.ts'],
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

test('StompRealm.installGlobals supports object and callback installers and guards dispose', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const realm = new mod.StompRealm({
			id: 'w522-install',
			url: 'https://app.example/',
		});
		realm.installGlobals({ injectedNum: 41 });
		realm.installGlobals((g) => {
			g.injectedAdd = (n) => n + 1;
		});
		assert.equal(realm.evaluate('injectedAdd(injectedNum)'), 42);

		realm.dispose();
		assert.throws(() => realm.installGlobals({ x: 1 }), /disposed/);
		assert.throws(() => realm.installGlobals(() => {}), /disposed/);
	} finally {
		await cleanup();
	}
});

test('StompRealm invokes onLocalStorageChange and isolates storage events to live same-origin siblings', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const changes = [];
		const rA = new mod.StompRealm({
			id: 'rA',
			url: 'https://same.example/pageA',
			onLocalStorageChange: (ev) => changes.push(ev),
		});
		const rB = new mod.StompRealm({
			id: 'rB',
			url: 'https://same.example/pageB',
		});
		const rDisposed = new mod.StompRealm({
			id: 'rD',
			url: 'https://same.example/pageD',
		});
		const rOther = new mod.StompRealm({
			id: 'rO',
			url: 'https://other.example/pageO',
		});

		rB.evaluate(`
			globalThis.__events = [];
			globalThis.addEventListener('storage', (ev) => {
				globalThis.__events.push([ev.key, ev.oldValue, ev.newValue]);
			});
		`);
		rDisposed.evaluate(`
			globalThis.__events = [];
			globalThis.addEventListener('storage', (ev) => {
				globalThis.__events.push([ev.key, ev.oldValue, ev.newValue]);
			});
		`);
		rDisposed.dispose();
		rOther.evaluate(`
			globalThis.__events = [];
			globalThis.addEventListener('storage', (ev) => {
				globalThis.__events.push([ev.key, ev.oldValue, ev.newValue]);
			});
		`);
		rA.evaluate(`
			globalThis.__events = [];
			globalThis.addEventListener('storage', (ev) => {
				globalThis.__events.push([ev.key, ev.oldValue, ev.newValue]);
			});
			localStorage.setItem('k', 'v1');
			localStorage.setItem('k', 'v2');
			localStorage.removeItem('k');
		`);

		assert.ok(changes.length >= 3);
		assert.deepEqual(JSON.parse(rA.evaluate('JSON.stringify(__events)')), []);
		assert.deepEqual(
			JSON.parse(rOther.evaluate('JSON.stringify(__events)')),
			[],
		);
		assert.deepEqual(JSON.parse(rB.evaluate('JSON.stringify(__events)')), [
			['k', null, 'v1'],
			['k', 'v1', 'v2'],
			['k', 'v2', null],
		]);

		rA.dispose();
		rB.dispose();
		rOther.dispose();
	} finally {
		await cleanup();
	}
});
