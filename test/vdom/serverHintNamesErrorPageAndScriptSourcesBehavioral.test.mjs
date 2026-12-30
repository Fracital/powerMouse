import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-hints-error-sources-entry.mjs`;
const bundle = `${outDir}server-hints-error-sources.mjs`;

writeFileSync(
	entry,
	`export { HINT_FEATURES, isSentByDefault, isEnabledForAll, isHintName, parseAcceptCH } from ${JSON.stringify(`${root}src/server/hintNames.ts`)};
export { isDocumentDestination, errorReportScript } from ${JSON.stringify(`${root}src/server/errorPage.ts`)};
export { storeScriptSource, matchScriptSourceSlice, matchScriptSource } from ${JSON.stringify(`${root}src/server/scriptSources.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	HINT_FEATURES,
	isSentByDefault,
	isEnabledForAll,
	isHintName,
	parseAcceptCH,
	isDocumentDestination,
	errorReportScript,
	storeScriptSource,
	matchScriptSourceSlice,
	matchScriptSource,
} = await import(pathToFileURL(bundle).href);

test('hintNames maps features, checks defaults, and parses Accept-CH', () => {
	assert.equal(HINT_FEATURES['sec-ch-ua-platform'], 'ch-ua-platform');
	assert.equal(isSentByDefault('sec-ch-ua'), true);
	assert.equal(isSentByDefault('sec-ch-dpr'), false);
	assert.equal(isEnabledForAll('ch-save-data'), true);
	assert.equal(isEnabledForAll('ch-dpr'), false);
	assert.equal(isHintName('viewport-width'), true);
	assert.equal(isHintName('x-unknown'), false);

	assert.deepEqual(parseAcceptCH(''), []);
	assert.deepEqual(
		parseAcceptCH('Sec-CH-DPR;q=1, unknown-token, sec-ch-dpr, Save-Data'),
		['sec-ch-dpr', 'save-data'],
	);
	assert.equal(parseAcceptCH('bad token with spaces'), null);
});

test('errorPage classifies document destinations and escapes script literals', () => {
	assert.equal(isDocumentDestination('document'), true);
	assert.equal(isDocumentDestination('iframe'), true);
	assert.equal(isDocumentDestination('script'), false);

	const script = errorReportScript(
		'https://example.com/</script><x>&y',
		'client-1',
	);
	assert.ok(script.startsWith('<script>'));
	assert.ok(script.endsWith('</script>'));
	assert.ok(!script.slice(8, -9).includes('</script>'));
	assert.ok(script.includes('\\u003c/script\\u003e'));
	assert.ok(script.includes('client-1'));
});

test('scriptSources validates keys, slices bounds including NaN, and serves stored Blob', async () => {
	assert.equal(await matchScriptSourceSlice('badkey'), null);
	assert.equal((await matchScriptSource('badkey')).status, 404);

	storeScriptSource('abc123def', new Blob(['hello world']));
	assert.equal(await matchScriptSourceSlice('abc123def'), 'hello world');
	assert.equal(await matchScriptSourceSlice('abc123def', 6, 11), 'world');
	assert.equal(await matchScriptSourceSlice('abc123def', -1, 3), null);
	assert.equal(await matchScriptSourceSlice('abc123def', 5, 2), null);
	assert.equal(await matchScriptSourceSlice('abc123def', NaN, 3), null);
	assert.equal(await matchScriptSourceSlice('abc123def', 0, NaN), null);
	assert.equal(await matchScriptSourceSlice('abc123def', 0, 99), null);

	const res = await matchScriptSource('abc123def');
	assert.equal(res.status, 200);
	assert.equal(await res.text(), 'hello world');
});
