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

test('server cors: corpBlocks enforces same-origin, same-site, null origin, and scheme downgrade', async () => {
	const { mod, cleanup } = await loadModule('src/server/cors.ts', 'corpBlocks');
	try {
		const target = new URL('https://api.example.com/data');
		const sameOrigin = new Headers({
			'cross-origin-resource-policy': 'same-origin',
		});
		const sameSite = new Headers({
			'cross-origin-resource-policy': ' same-site ',
		});
		const crossOrigin = new Headers({
			'cross-origin-resource-policy': 'cross-origin',
		});

		assert.equal(
			mod.corpBlocks(sameOrigin, 'https://api.example.com', target, true),
			false,
		);
		assert.equal(
			mod.corpBlocks(sameOrigin, 'https://web.example.com', target, true),
			true,
		);
		assert.equal(
			mod.corpBlocks(sameSite, 'https://web.example.com', target, true),
			false,
		);
		assert.equal(
			mod.corpBlocks(sameSite, 'http://web.example.com', target, true),
			true,
		);
		assert.equal(mod.corpBlocks(sameSite, 'null', target, true), true);
		assert.equal(
			mod.corpBlocks(sameSite, 'https://other.test', target, false),
			true,
		);
		assert.equal(
			mod.corpBlocks(crossOrigin, 'https://other.test', target, false),
			false,
		);
		assert.equal(
			mod.corpBlocks(new Headers(), 'https://other.test', target, false),
			false,
		);
	} finally {
		cleanup();
	}
});

test('server clearSiteData: siteDataTypes parses quoted directives only', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/clearSiteData.ts',
		'siteDataTypes',
	);
	try {
		assert.deepEqual([...mod.siteDataTypes(null)], []);
		assert.deepEqual([...mod.siteDataTypes('')], []);
		assert.deepEqual([...mod.siteDataTypes('cookies, storage')], []);
		assert.deepEqual([...mod.siteDataTypes('"a""b"')], []);
		assert.deepEqual(
			[...mod.siteDataTypes(' "cookies" , unquoted, "storage", "*" ')].sort(),
			['*', 'cookies', 'storage'],
		);
	} finally {
		cleanup();
	}
});
