import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('controllerId: validates allowed characters and length bounds', async () => {
	const { controllerId, releaseControllerId } = await loadBundle(
		`export { controllerId, releaseControllerId } from './src/controller/id.ts';`,
	);

	assert.equal(controllerId('abc_123-XYZ'), 'abc_123-XYZ');
	assert.equal(controllerId('a'.repeat(32)), 'a'.repeat(32));
	assert.throws(() => controllerId(''), TypeError);
	assert.throws(() => controllerId('a'.repeat(33)), TypeError);
	assert.throws(() => controllerId('bad/id'), TypeError);
	assert.throws(() => controllerId('bad id'), TypeError);
	assert.throws(() => controllerId(123), TypeError);
	// releasing an unheld id is a safe no-op
	releaseControllerId('missing-id');
});

test('syncFreezes: returns false on Chromium/Firefox UA and null when Worker is absent', async () => {
	const origNav = globalThis.navigator;
	const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
	try {
		Object.defineProperty(globalThis, 'navigator', {
			configurable: true,
			value: { userAgent: 'Mozilla/5.0 Chrome/157.0.0.0 Safari/537.36' },
		});
		const modChrome = await loadBundle(
			`export { syncFreezes } from './src/controller/syncFreezes.ts';`,
		);
		assert.equal(await modChrome.syncFreezes(), false);

		Object.defineProperty(globalThis, 'navigator', {
			configurable: true,
			value: { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/160.0' },
		});
		const modFf = await loadBundle(
			`export { syncFreezes } from './src/controller/syncFreezes.ts';`,
		);
		assert.equal(await modFf.syncFreezes(), false);

		Object.defineProperty(globalThis, 'navigator', {
			configurable: true,
			value: { userAgent: 'Mozilla/5.0 AppleWebKit/605.1.15 Safari/605.1.15' },
		});
		const modSafari = await loadBundle(
			`export { syncFreezes } from './src/controller/syncFreezes.ts';`,
		);
		assert.equal(await modSafari.syncFreezes(), null);
	} finally {
		if (origDesc) Object.defineProperty(globalThis, 'navigator', origDesc);
		else if (origNav === undefined) delete globalThis.navigator;
	}
});
