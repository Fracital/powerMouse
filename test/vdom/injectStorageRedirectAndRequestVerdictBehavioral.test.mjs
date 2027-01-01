import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entryPoint, label) {
	const outDir = join(
		tmpdir(),
		`stomp-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${label}.mjs`);
	await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('storageRedirect: redirects mapped handle receivers and strips partition/origin suffixes', async () => {
	const { mod, cleanup } = await loadModule(
		'src/inject/storageRedirect.ts',
		'storageRedirect',
	);
	try {
		const winObj = { kind: 'window-idb' };
		const handleObj = { kind: 'handle-idb' };
		assert.deepEqual(mod.redirected(null, 'k1'), [null, 'k1']);
		assert.deepEqual(mod.redirected(handleObj, 'k1'), [handleObj, 'k1']);

		mod.storageRedirects.set(handleObj, [winObj, 'first-party']);
		assert.deepEqual(mod.redirected(handleObj, 'k1'), [winObj, 'first-party']);

		// unsuffixed strips '@key' and '@origin' only at exact '@' boundary.
		assert.equal(mod.unsuffixed('mydb@k1', 'k1', 'orig'), 'mydb');
		assert.equal(mod.unsuffixed('mydb@orig', 'k1', 'orig'), 'mydb');
		assert.equal(mod.unsuffixed('@orig', 'k1', 'orig'), '');
		assert.equal(mod.unsuffixed('mydbk1', 'k1', 'orig'), 'mydbk1');
		assert.equal(mod.unsuffixed('mydb@other', 'k1', 'orig'), 'mydb@other');
		assert.equal(mod.unsuffixed('mydb', 'orig', 'orig'), 'mydb');
	} finally {
		cleanup();
	}
});

test('requestVerdict and Module: forward worker verdicts safely and store client reference', async () => {
	const { mod: verdictMod, cleanup: c1 } = await loadModule(
		'src/inject/requestVerdict.ts',
		'requestVerdict',
	);
	const { mod: moduleMod, cleanup: c2 } = await loadModule(
		'src/inject/Module.ts',
		'Module',
	);
	try {
		const url = new URL('https://app.example/a.js');
		assert.equal(verdictMod.requestRefused({}, 'script-src', url), false);
		let seen = null;
		const workerClient = {
			requestVerdict(directive, target, reportTimes, sourced) {
				seen = { directive, href: target.href, reportTimes, sourced };
				return true;
			},
		};
		assert.equal(
			verdictMod.requestRefused(workerClient, 'connect-src', url, 2, true),
			true,
		);
		assert.deepEqual(seen, {
			directive: 'connect-src',
			href: 'https://app.example/a.js',
			reportTimes: 2,
			sourced: true,
		});

		const client = { id: 'c1' };
		class SubModule extends moduleMod.default {
			getClient() {
				return this.client;
			}
		}
		assert.equal(new SubModule(client).getClient(), client);
	} finally {
		c1();
		c2();
	}
});
