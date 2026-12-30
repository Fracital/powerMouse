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

test('server swParts: extracts named parts, unescapes closing comment, throws on missing part', async () => {
	const { mod, cleanup } = await loadModule('src/server/swParts.ts', 'swParts');
	const prev = globalThis.__stompSwParts;
	globalThis.__stompSwParts = new Function(
		'/*\u0002alpha\u0003hello *\u0001/ world\u0002beta\u0003second*/',
	);
	try {
		assert.equal(mod.swPart('alpha'), 'hello */ world');
		assert.equal(mod.swPart('beta'), 'second');
		assert.throws(() => mod.swPart('missing'), /carries no part 'missing'/);
	} finally {
		globalThis.__stompSwParts = prev;
		cleanup();
	}
});

test('server siteContext: contextDeparture and contextArrived round-trip', async () => {
	const { mod: siteCtx, cleanup: c1 } = await loadModule(
		'src/server/siteContext.ts',
		'siteContext',
	);
	try {
		assert.equal(
			await siteCtx.contextDeparture(
				'https://proxy.test/s/unknown',
				'https://unknown.example',
				'/stomp/missing/',
			),
			undefined,
		);

		// invalid or undefined contexts are safe no-ops
		siteCtx.contextArrived(undefined, null, '/stomp/d1/', true);
		siteCtx.contextArrived(
			{ upgradeInsecure: true },
			'https://proxy.test/s/arrived',
			'/stomp/d1/',
			false,
		);
		const departed = await siteCtx.contextDeparture(
			'https://proxy.test/s/arrived',
			null,
			'/stomp/d1/',
		);
		assert.deepEqual(departed, { upgradeInsecure: true });

		// arriving with a top-level viewport carries hints across departure
		const topDoc = {
			origin: 'https://top.example',
			top: 'https://top.example',
			topLevel: true,
			enabled: new Set(),
			policy: {
				self: 'https://top.example',
				disabled: new Set(),
				declared: new Map(),
			},
			delegated: new Map(),
			parentOrigin: 'https://top.example',
			features: new Map(),
			allFeatures: new Map(),
		};
		siteCtx.contextArrived(
			{
				hints: {
					parent: topDoc,
					top: topDoc,
					accepted: ['sec-ch-dpr'],
					viewport: [1200, 800],
				},
			},
			'https://proxy.test/s/parent#hash',
			'/stomp/d2/',
			true,
		);
		const roundTrip = await siteCtx.contextDeparture(
			'https://proxy.test/s/parent',
			'https://top.example',
			'/stomp/d2/',
		);
		assert.ok(roundTrip?.hints);
		assert.deepEqual(roundTrip.hints.viewport, [1200, 800]);
		assert.deepEqual(roundTrip.hints.accepted, ['sec-ch-dpr']);
	} finally {
		c1();
	}
});
