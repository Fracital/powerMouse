import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource, plugins = []) {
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
		plugins,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('clearSiteData: siteDataTypes parses quoted tokens and ignores unquoted/malformed', async () => {
	const { siteDataTypes } = await loadBundle(
		`export { siteDataTypes } from './src/server/clearSiteData.ts';`,
	);

	assert.deepEqual([...siteDataTypes(null)], []);
	assert.deepEqual([...siteDataTypes('')], []);
	assert.deepEqual([...siteDataTypes('cookies, storage')], []);
	assert.deepEqual(
		[...siteDataTypes(' "cookies" , storage , "cache" , "bad"quote" ')],
		['cookies', 'cache'],
	);
	assert.deepEqual([...siteDataTypes('"*"')], ['*']);
});

test('mediaLoads: recordCrossedMedia and mediaCrossed strip hash and fall back without IDB', async () => {
	const mod = await loadBundle(
		`export { recordCrossedMedia, mediaCrossed } from './src/server/mediaLoads.ts';`,
		[
			{
				name: 'stub-storedb',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/storeDB$/ }, () => ({
						path: 'stub:storeDB',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export async function openStoreDB() {
								throw new Error('no idb');
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	);

	const url = 'https://proxy.example/stomp/k/media/v.mp4';
	assert.equal(await mod.mediaCrossed(url), false);
	await mod.recordCrossedMedia(`${url}#t=10`);
	assert.equal(await mod.mediaCrossed(`${url}#t=20`), true);
	assert.equal(
		await mod.mediaCrossed('https://proxy.example/stomp/k/media/other.mp4'),
		false,
	);
});
