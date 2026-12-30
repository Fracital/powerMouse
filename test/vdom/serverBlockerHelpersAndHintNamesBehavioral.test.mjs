import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, name) {
	const outDir = join(
		tmpdir(),
		`stomp-${name}-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${name}.mjs`);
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

test('server blocker: scriptletKey and missing-module Blocker failure path', async () => {
	const { mod, cleanup } = await loadModule('src/server/blocker.ts', 'blocker');
	try {
		assert.equal(mod.scriptletKey('single()'), 'single()');
		assert.equal(mod.scriptletKey('b()\na()\nc()'), 'a()\nb()\nc()');

		mod.heardBlockerBytes({ blocker: new ArrayBuffer(8) });
		mod.trafficUpstream(Promise.resolve());

		const blocker = new mod.Blocker(
			{
				lists: [],
				resources: '[]',
				refreshMs: 60_000,
				byDefault: false,
			},
			async () => new Response(''),
			async () => null,
		);
		assert.equal(await blocker.settled(true, 500), false);
		assert.equal(blocker.ready, false);
		assert.equal(blocker.failed, true);
		assert.match(blocker.lastError ?? '', /blocker module/);
	} finally {
		cleanup();
	}
});

test('server hintNames: predicates and parseAcceptCH', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/hintNames.ts',
		'hintNames',
	);
	try {
		assert.equal(mod.HINT_FEATURES['sec-ch-dpr'], 'ch-dpr');
		assert.equal(mod.isHintName('sec-ch-dpr'), true);
		assert.equal(mod.isHintName('not-a-hint'), false);
		assert.equal(mod.isHintName('__proto__'), false);

		for (const name of mod.SENT_BY_DEFAULT) {
			assert.equal(mod.isSentByDefault(name), true);
		}
		assert.equal(mod.isSentByDefault('sec-ch-dpr'), false);

		for (const feature of mod.ENABLED_FOR_ALL) {
			assert.equal(mod.isEnabledForAll(feature), true);
		}
		assert.equal(mod.isEnabledForAll('ch-dpr'), false);

		assert.deepEqual(mod.parseAcceptCH('   '), []);
		assert.deepEqual(
			mod.parseAcceptCH(
				'Sec-CH-DPR;q=0.9, unknown-token, sec-ch-dpr, Sec-CH-Width',
			),
			['sec-ch-dpr', 'sec-ch-width'],
		);
		assert.equal(mod.parseAcceptCH('sec-ch-dpr, "quoted"'), null);
	} finally {
		cleanup();
	}
});
