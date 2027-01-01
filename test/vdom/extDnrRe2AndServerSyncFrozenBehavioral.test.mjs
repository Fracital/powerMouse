import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-re2-syncfrozen-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const entry = join(outDir, 'entry.ts');
	const outFile = join(outDir, 'bundle.mjs');
	writeFileSync(
		entry,
		[
			`export { compileRE2, replaceFirst } from ${JSON.stringify(join(process.cwd(), 'src/extensions/dnr/re2.ts'))};`,
			`export { syncFrozen, knowSyncFrozen, syncSeed } from ${JSON.stringify(join(process.cwd(), 'src/server/syncFrozen.ts'))};`,
		].join('\n'),
	);
	await esbuild.build({
		entryPoints: [entry],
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

test('re2 compileRE2 handles valid/invalid patterns and replaceFirst expands backreferences (E1047)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { compileRE2, replaceFirst } = mod;

		const ok = compileRE2('^https://([a-z]+)\\.example/(.*)$', {
			caseSensitive: false,
			requireCapturing: true,
		});
		assert.equal(ok.ok, true);
		assert.equal(ok.groups, 2);
		assert.ok(ok.programSize > 0);
		assert.ok(ok.flags.includes('i'));

		const bad = compileRE2('([a-z]+', {
			caseSensitive: true,
			requireCapturing: false,
		});
		assert.equal(bad.ok, false);
		assert.equal(bad.reason, 'syntaxError');

		const replaced = replaceFirst(
			'https://site.example/old/page?a=1',
			{
				pattern: '^https://([^/]+)/old/(.*)$',
				options: { caseSensitive: true, requireCapturing: true },
			},
			'https://\\1/new/\\2?$1',
		);
		assert.equal(replaced, 'https://site.example/new/page?a=1?$1');
	} finally {
		cleanup();
	}
});

test('syncFrozen returns undefined seed when not frozen and collects cookies/storage when frozen (E1047)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { syncFrozen, knowSyncFrozen, syncSeed } = mod;

		assert.equal(syncFrozen(), undefined);
		const fakeCookies = {
			get: async () => new Map([['sid', 'abc']]),
		};
		const fakeStorage = {
			localStorage: { getAll: async () => ({ k: 'v' }) },
			sessionStorage: { getAll: async () => ({ s: '1' }) },
		};

		// Before frozen=true, syncSeed returns undefined
		assert.equal(
			await syncSeed(
				new URL('https://example.com/'),
				'https://example.com',
				false,
				fakeCookies,
				fakeStorage,
			),
			undefined,
		);

		knowSyncFrozen(
			true,
			async () => true,
			() => {},
		);
		assert.equal(syncFrozen(), true);

		const seed = await syncSeed(
			new URL('https://example.com/'),
			'https://example.com',
			false,
			fakeCookies,
			fakeStorage,
		);
		assert.equal(seed.key, 'https://example.com');
		assert.deepEqual(seed.cookies, [['sid', 'abc']]);
		assert.deepEqual(seed.local, { k: 'v' });
		assert.deepEqual(seed.session, { s: '1' });
	} finally {
		cleanup();
	}
});
