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
		`stomp-ch-apply-test-${process.pid}-${Date.now()}`,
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

test('clientHints applyClientHints: strips browser hints, respects secure/policy/pageRequest, builds UA and display hints', async () => {
	const prevLocation = globalThis.location;
	globalThis.location = new URL('https://proxy.test/sw.js');
	const { mod, cleanup } = await loadClientHintsModule();
	try {
		// insecure target gets browser hints stripped and nothing added
		const insecureHeaders = new Headers({
			'sec-ch-ua': '"Old";v="1"',
			dpr: '3',
		});
		const insecureSent = await mod.applyClientHints(
			insecureHeaders,
			{
				target: new URL('http://insecure.example/'),
				secure: false,
				navigation: true,
				topLevel: true,
				doc: null,
				top: null,
				directory: '/stomp/d1/',
				pageRequest: false,
			},
			fakeIdentity,
		);
		assert.equal(insecureSent.size, 0);
		assert.equal(insecureHeaders.get('sec-ch-ua'), null);
		assert.equal(insecureHeaders.get('dpr'), null);

		// pageRequest keeps legacy hint (dpr) when not overwritten
		const pageHeaders = new Headers({ dpr: '4', 'sec-ch-ua': '"Old";v="1"' });
		await mod.applyClientHints(
			pageHeaders,
			{
				target: new URL('https://other.example/api'),
				secure: true,
				navigation: false,
				topLevel: false,
				doc: null,
				top: null,
				directory: '/stomp/d1/',
				pageRequest: true,
			},
			fakeIdentity,
		);
		assert.equal(pageHeaders.get('dpr'), '4');
		assert.equal(pageHeaders.get('sec-ch-ua'), '"Chromium";v="158"');
		assert.equal(pageHeaders.get('sec-ch-ua-mobile'), '?0');
		assert.equal(pageHeaders.get('sec-ch-ua-platform'), '"Linux"');

		// record display + top-level document accepting high-entropy hints
		mod.recordReport('/stomp/d1/', undefined, {
			top: true,
			viewport: [1920, 1080],
			dpr: 2,
			colorScheme: 'dark',
			reducedMotion: 'reduce',
			reducedTransparency: 'no-preference',
		});
		const doc = mod.recordDocument('https://proxy.test/s/top', 'c-top', {
			origin: 'https://top.example',
			top: 'https://top.example',
			topLevel: true,
			enabled: new Set([
				'sec-ch-ua-arch',
				'sec-ch-ua-bitness',
				'sec-ch-ua-wow64',
				'sec-ch-ua-form-factors',
				'sec-ch-dpr',
				'sec-ch-viewport-width',
				'sec-ch-prefers-color-scheme',
				'sec-ch-prefers-reduced-motion',
			]),
			permissionsPolicy: null,
			parent: null,
		});

		const sameOriginHeaders = new Headers();
		const sent = await mod.applyClientHints(
			sameOriginHeaders,
			{
				target: new URL('https://top.example/app.js'),
				secure: true,
				navigation: false,
				topLevel: false,
				doc,
				top: 'https://top.example',
				directory: '/stomp/d1/',
				pageRequest: false,
			},
			fakeIdentity,
		);
		assert.equal(sent.has('sec-ch-ua-arch'), true);
		assert.equal(sameOriginHeaders.get('sec-ch-ua-arch'), '"x86"');
		assert.equal(sameOriginHeaders.get('sec-ch-ua-bitness'), '"64"');
		assert.equal(sameOriginHeaders.get('sec-ch-ua-wow64'), '?0');
		assert.equal(sameOriginHeaders.get('sec-ch-ua-form-factors'), '"Desktop"');
		assert.equal(sameOriginHeaders.get('sec-ch-dpr'), '2');
		assert.equal(sameOriginHeaders.get('sec-ch-viewport-width'), '1920');
		assert.equal(sameOriginHeaders.get('sec-ch-prefers-color-scheme'), 'dark');
		assert.equal(
			sameOriginHeaders.get('sec-ch-prefers-reduced-motion'),
			'reduce',
		);

		// cross-origin subresource without delegation does not get high-entropy hints
		const crossHeaders = new Headers();
		await mod.applyClientHints(
			crossHeaders,
			{
				target: new URL('https://cdn.other.example/lib.js'),
				secure: true,
				navigation: false,
				topLevel: false,
				doc,
				top: 'https://top.example',
				directory: '/stomp/d1/',
				pageRequest: false,
			},
			fakeIdentity,
		);
		assert.equal(crossHeaders.get('sec-ch-ua'), '"Chromium";v="158"');
		assert.equal(crossHeaders.get('sec-ch-ua-arch'), null);
		assert.equal(crossHeaders.get('sec-ch-dpr'), null);
	} finally {
		globalThis.location = prevLocation;
		cleanup();
	}
});
