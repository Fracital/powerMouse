import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadClearSiteData() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/clearSiteData.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('siteDataTypes parses quoted tokens and rejects unquoted, malformed, or inner-quote entries', async () => {
	const { siteDataTypes } = await loadClearSiteData();

	assert.deepEqual([...siteDataTypes(null)], []);
	assert.deepEqual([...siteDataTypes('')], []);
	assert.deepEqual([...siteDataTypes('   , ,  ')], []);
	assert.deepEqual([...siteDataTypes('cookies, storage, *')], []);
	assert.deepEqual([...siteDataTypes('"*", "cookies"')], ['*', 'cookies']);
	assert.deepEqual(
		[...siteDataTypes(' \t "cache" , "cookies" , \n "storage" , "cookies" ')],
		['cache', 'cookies', 'storage'],
	);
	assert.deepEqual([...siteDataTypes('""')], ['']);
	assert.deepEqual([...siteDataTypes('"')], []);
	assert.deepEqual([...siteDataTypes('"a"b"')], []);
	assert.deepEqual([...siteDataTypes('"cache" extra, "storage"')], ['storage']);
	assert.deepEqual([...siteDataTypes('cookies, "cache"')], ['cache']);
	assert.deepEqual([...siteDataTypes('\u00a0"cookies"\u00a0')], ['cookies']);
});
