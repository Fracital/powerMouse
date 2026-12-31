import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w452-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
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

test('rewriteWorkerClassicDynamicImports rewrites live import() and skips strings, comments, regex, and members', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const out = mod.rewriteWorkerClassicDynamicImports(
			[
				'const a = import("./mod.js");',
				'const b = "import(\'./skip.js\')";',
				'// import("./comment.js")',
				'/* import("./block.js") */',
				'const c = obj.import("./member.js");',
				'const d = /import\\(x\\)/;',
				'const e = `ok:${import("./tpl.js")}`;',
			].join('\n'),
			'__dyn',
		);

		assert.ok(out.includes('const a = __dyn("./mod.js");'));
		assert.ok(out.includes('const b = "import(\'./skip.js\')";'));
		assert.ok(out.includes('// import("./comment.js")'));
		assert.ok(out.includes('/* import("./block.js") */'));
		assert.ok(out.includes('const c = obj.import("./member.js");'));
		assert.ok(out.includes('const d = /import\\(x\\)/;'));
		assert.ok(out.includes('const e = `ok:${__dyn("./tpl.js")}`;'));

		assert.equal(
			mod.rewriteWorkerClassicDynamicImports('const x = 1;', '__dyn'),
			'const x = 1;',
		);
	} finally {
		await cleanup();
	}
});
