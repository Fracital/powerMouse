import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * as de from './src/server/documentEncodings.ts';
				export * as csd from './src/server/clearSiteData.ts';
				export { LEGACY_FS_CLEAR } from './src/transport/messages.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('documentEncodings stores legacy encodings, clears on utf-8/utf-16, and evicts above 512', async () => {
	const { de } = await loadModules();

	assert.equal(de.documentEncodingOf(undefined), 'utf-8');
	assert.equal(de.documentEncodingOf('missing'), 'utf-8');

	de.rememberDocumentEncoding(undefined, 'shift_jis');
	de.rememberDocumentEncoding('c1', 'windows-1252');
	assert.equal(de.documentEncodingOf('c1'), 'windows-1252');

	de.rememberDocumentEncoding('c1', 'utf-8');
	assert.equal(de.documentEncodingOf('c1'), 'utf-8');

	de.rememberDocumentEncoding('c1', 'iso-8859-1');
	de.rememberDocumentEncoding('c1', 'utf-16le');
	assert.equal(de.documentEncodingOf('c1'), 'utf-8');

	for (let i = 0; i < 530; i++) {
		de.rememberDocumentEncoding(`e-${i}`, 'euc-jp');
	}
	assert.equal(de.documentEncodingOf('e-0'), 'utf-8');
	assert.equal(de.documentEncodingOf('e-529'), 'euc-jp');
});

test('clearSiteData parses quoted-only siteDataTypes and settles legacyFileSystemCleared', async () => {
	const { csd, LEGACY_FS_CLEAR } = await loadModules();

	assert.deepEqual([...csd.siteDataTypes(null)], []);
	assert.deepEqual([...csd.siteDataTypes('')], []);
	assert.deepEqual(
		[...csd.siteDataTypes('cookies, "storage", "cache", "a"b"')],
		['storage', 'cache'],
	);
	assert.deepEqual(
		[...csd.siteDataTypes('\t"*" , \u00a0"cookies" ')],
		['*', 'cookies'],
	);

	// Non-string ids are safely ignored.
	csd.legacyFileSystemCleared(null);
	csd.legacyFileSystemCleared(123);

	const prevClients = globalThis.clients;
	let clearedId = null;
	globalThis.clients = {
		matchAll: async () => [
			{
				postMessage: (msg) => {
					const payload = msg[LEGACY_FS_CLEAR];
					if (payload) {
						clearedId = payload.id;
						queueMicrotask(() => csd.legacyFileSystemCleared(payload.id));
					}
				},
			},
		],
	};
	try {
		await csd.clearSiteData(
			new Set(['storage']),
			new URL('https://site.test/'),
			'',
			undefined,
			{ clearSite: async () => {} },
			undefined,
			() => 'test',
		);
	} finally {
		globalThis.clients = prevClients;
	}
	assert.equal(typeof clearedId, 'string');
});
