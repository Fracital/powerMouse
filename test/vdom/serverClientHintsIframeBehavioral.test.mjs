import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadClientHintsModule() {
	const outDir = join(
		tmpdir(),
		`stomp-ch-iframe-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'clientHints.mjs');
	await esbuild.build({
		entryPoints: ['src/server/clientHints.ts'],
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

const fakeIdentity = {
	brands: [{ brand: 'Chromium', version: '158' }],
	fullVersionList: [{ brand: 'Chromium', version: '158.0.1.2' }],
	mobile: false,
	uaPlatform: 'Linux',
	architecture: 'x86',
	bitness: '64',
	model: '',
	platformVersion: '6.8.0',
	fullVersion: '158.0.1.2',
	wow64: false,
	formFactors: ['Desktop'],
};

test('clientHints applyClientHints: iframe navigation delegates via allow and delegate-ch', async () => {
	const prevLocation = globalThis.location;
	globalThis.location = new URL('https://proxy.test/sw.js');
	const { mod, cleanup } = await loadClientHintsModule();
	try {
		await mod.persistAcceptCH(
			'https://top.example',
			'sec-ch-ua-arch, sec-ch-dpr',
		);
		mod.recordReport('/stomp/d1/', undefined, {
			top: true,
			viewport: [1280, 720],
			dpr: 1.5,
			colorScheme: 'light',
		});

		const parent = mod.recordDocument('https://proxy.test/s/top', 'c-top', {
			origin: 'https://top.example',
			top: 'https://top.example',
			topLevel: true,
			enabled: new Set(['sec-ch-ua-arch', 'sec-ch-dpr']),
			permissionsPolicy: 'ch-ua-arch=(self)',
			parent: null,
		});
		mod.applyMeta(
			parent,
			'<meta http-equiv="delegate-ch" content="sec-ch-dpr https://frame.example">',
		);

		// cross-origin frame without allow gets delegated sec-ch-dpr, not sec-ch-ua-arch
		const h1 = new Headers();
		await mod.applyClientHints(
			h1,
			{
				target: new URL('https://frame.example/embed'),
				secure: true,
				navigation: true,
				topLevel: false,
				doc: parent,
				top: 'https://top.example',
				directory: '/stomp/d1/',
				pageRequest: false,
			},
			fakeIdentity,
		);
		assert.equal(h1.get('sec-ch-dpr'), '1.5');
		assert.equal(h1.get('sec-ch-ua-arch'), null);

		// iframe allow attribute delegates ch-ua-arch to the frame origin
		const h2 = new Headers();
		await mod.applyClientHints(
			h2,
			{
				target: new URL('https://frame.example/embed'),
				secure: true,
				navigation: true,
				topLevel: false,
				doc: parent,
				top: 'https://top.example',
				directory: '/stomp/d1/',
				pageRequest: false,
				allow: 'ch-ua-arch https://frame.example',
			},
			fakeIdentity,
		);
		assert.equal(h2.get('sec-ch-ua-arch'), '"x86"');
		assert.equal(h2.get('sec-ch-dpr'), '1.5');

		// top-level navigation carries accepted hints without needing a doc
		const hTop = new Headers();
		const sentTop = await mod.applyClientHints(
			hTop,
			{
				target: new URL('https://top.example/next'),
				secure: true,
				navigation: true,
				topLevel: true,
				doc: null,
				top: 'https://top.example',
				directory: '/stomp/d1/',
				pageRequest: false,
			},
			fakeIdentity,
		);
		assert.equal(sentTop.has('sec-ch-ua-arch'), true);
		assert.equal(hTop.get('sec-ch-ua-arch'), '"x86"');
		assert.equal(hTop.get('sec-ch-dpr'), '1.5');

		// clearing Accept-CH removes persisted hints
		const cleared = await mod.persistAcceptCH('https://top.example', '');
		assert.equal(cleared.size, 0);
	} finally {
		globalThis.location = prevLocation;
		cleanup();
	}
});
