import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w609-beh-'));
	const out = path.join(dir, 'rewriter.mjs');
	await build({
		entryPoints: ['src/wasm/rewriter.ts'],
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

test('src/wasm/rewriter.ts handles unloaded module, sameRevision caching, unrewritten, and rewriterConfig', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.equal(mod.takeApart(), '');
		assert.equal(mod.hasRewriter(), false);
		assert.equal(mod.rewriterRevision(), null);
		assert.equal(mod.parsesInWasm('1 + 1', true), null);
		assert.equal(mod.printInWasm('foo()', 'callee'), null);
		assert.equal(mod.linkInWasm('export const a = 1;'), null);

		let calls = 0;
		const matchingInstance = {
			call(_input, flags) {
				calls += 1;
				assert.equal(flags, 32);
				return { output: mod.REVISION };
			},
		};
		assert.equal(mod.sameRevision(matchingInstance), true);
		assert.equal(mod.sameRevision(matchingInstance), true);
		assert.equal(calls, 1);

		const mismatchInstance = {
			call() {
				return { output: '0' };
			},
		};
		assert.equal(mod.sameRevision(mismatchInstance), false);

		// unrewritten default passthrough vs allowInvalidJs: false
		const warnings = [];
		const origWarn = console.warn;
		console.warn = (msg) => warnings.push(String(msg));
		try {
			const fakeUrl = 'https://example.test/a.js';
			assert.equal(
				mod.unrewritten('const x = 1;', fakeUrl, {}, 'bad syntax'),
				'const x = 1;',
			);
			const loud = mod.unrewritten(
				'const x = 1;',
				fakeUrl,
				{ allowInvalidJs: false },
				'bad syntax',
			);
			assert.match(loud, /^throw new SyntaxError\(/);
			assert.equal(warnings.length, 2);
		} finally {
			console.warn = origWarn;
		}

		// rewriterConfig emits helper names and appends api for workletModule
		const baseCfg = mod.rewriterConfig({});
		assert.match(baseCfg, /^access\t/m);
		assert.match(baseCfg, /^client\t/m);
		assert.match(baseCfg, /^globalProxy\t/m);
		assert.match(baseCfg, /^globalName\t/m);
		assert.doesNotMatch(baseCfg, /^api\t/m);

		const workletCfg = mod.rewriterConfig({}, 'workletModule');
		assert.match(workletCfg, /^api\t/m);
	} finally {
		await cleanup();
	}
});
