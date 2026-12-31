import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w523-beh-'));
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

test('StompRealm maps parse SyntaxError to host SyntaxError and runtime SyntaxError to host TypeError', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const debugEvents = [];
		const realm = new mod.StompRealm({
			id: 'w523-eval',
			url: 'https://app.example/',
			debugHook: (ev) => debugEvents.push(ev),
		});

		// Parse error -> host SyntaxError.
		assert.throws(() => realm.evaluate('function ('), SyntaxError);

		// Runtime thrown SyntaxError -> host TypeError per TC39 ShadowRealm spec.
		assert.throws(
			() => realm.evaluate('throw new SyntaxError("runtime-only");'),
			(err) => err instanceof TypeError && /runtime-only/.test(err.message),
		);
		assert.equal(debugEvents.length, 1);
		assert.equal(debugEvents[0].direction, 'realm-to-host');

		// Non-callable object return is rejected by the membrane boundary.
		assert.throws(() => realm.evaluate('({ leaked: true })'), TypeError);

		// Callable function return is wrapped across the boundary.
		const add = realm.evaluate('(a, b) => a + b');
		assert.equal(typeof add, 'function');
		assert.equal(add(19, 23), 42);

		// Also verify the rewritten path (uses #prepareSource + L2 compileCache).
		const rwRealm = new mod.StompRealm({
			id: 'w523-rw',
			url: 'https://app.example/',
			rewriter: (src) => src,
		});
		assert.throws(() => rwRealm.evaluate('const x = ;'), SyntaxError);
		assert.throws(
			() => rwRealm.evaluate('throw new SyntaxError("rw-runtime");'),
			TypeError,
		);
		assert.equal(rwRealm.evaluate('6 * 7'), 42);
		assert.equal(rwRealm.evaluate('6 * 7'), 42);
		assert.equal(rwRealm.stats().cacheHits, 1);

		realm.dispose();
		rwRealm.dispose();
	} finally {
		await cleanup();
	}
});

test('StompRealm.importValue enforces boundary checks, missing binding errors, and dispose guard', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const realm = new mod.StompRealm({
			id: 'w523-mod',
			url: 'https://app.example/',
			moduleLoader: (specifier) => {
				if (specifier === 'mod:ok') {
					return {
						answer: 42,
						mul: (a, b) => a * b,
						obj: { nope: true },
					};
				}
				throw new Error(`missing ${specifier}`);
			},
		});

		assert.equal(await realm.importValue('mod:ok', 'answer'), 42);
		const mul = await realm.importValue('mod:ok', 'mul');
		assert.equal(typeof mul, 'function');
		assert.equal(mul(6, 7), 42);
		assert.equal(realm.stats().imports, 2);

		await assert.rejects(
			() => realm.importValue('mod:ok', 'doesNotExist'),
			/does not export binding/,
		);
		await assert.rejects(() => realm.importValue('mod:ok', 'obj'), TypeError);

		realm.dispose();
		await assert.rejects(
			() => realm.importValue('mod:ok', 'answer'),
			/disposed/,
		);
	} finally {
		await cleanup();
	}
});
