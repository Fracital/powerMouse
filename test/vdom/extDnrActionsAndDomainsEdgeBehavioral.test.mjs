import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					applyRequestHeaders,
					applyResponseHeaders,
					modifiedQuery,
					transformUrl,
					upgradeUrl,
				} from './src/extensions/dnr/actions.ts';
				export {
					bucketKey,
					domainHash,
					hostMatchesLists,
					hostSuffixes,
					sortedDomains,
					suffixHashes,
				} from './src/extensions/dnr/domains.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('dnr actions transformUrl escapes components, handles replaceOnly/clear flags, and resolves header conflicts', async () => {
	const {
		applyRequestHeaders,
		applyResponseHeaders,
		modifiedQuery,
		transformUrl,
		upgradeUrl,
	} = await loadModules();

	assert.equal(
		modifiedQuery('a=1&b=2&drop=3', {
			removeParams: ['drop'],
			addOrReplaceParams: [
				{ key: 'a', value: '9', replaceOnly: true },
				{ key: 'missing', value: 'x', replaceOnly: true },
				{ key: 'added', value: 'ok' },
			],
		}),
		'a=9&b=2&added=ok',
	);
	assert.equal(
		transformUrl(new URL('http://example.test/old?q=1#frag'), {
			scheme: 'https',
			host: '::1',
			port: '8443',
			path: 'new path?x#y',
			clearQuery: true,
			clearFragment: true,
		}),
		'https://[::1]:8443/new%20path%3Fx%23y',
	);
	assert.equal(
		upgradeUrl(new URL('http://example.test/a?b=1')),
		'https://example.test/a?b=1',
	);
	assert.equal(upgradeUrl(new URL('https://example.test/a')), null);

	// Same extension can append after set; different extension conflicts.
	const map = new Map([['cookie', 'a=1']]);
	const reqRes = applyRequestHeaders(map, [
		{
			extensionId: 'ext1',
			type: 'modifyHeaders',
			requestHeaders: [
				{ header: 'cookie', operation: 'set', value: 'b=2' },
				{ header: 'cookie', operation: 'append', value: 'c=3' },
			],
		},
		{
			extensionId: 'ext2',
			type: 'modifyHeaders',
			requestHeaders: [{ header: 'cookie', operation: 'set', value: 'bad=99' }],
		},
	]);
	assert.equal(reqRes.applied.length, 1);
	assert.equal(map.get('cookie'), 'b=2; c=3');

	// Hidden response header is skipped; set replaces all repeats.
	const respRes = applyResponseHeaders(
		[
			['Set-Cookie', 'a=1'],
			['X-Keep', 'old1'],
			['x-keep', 'old2'],
		],
		[
			{
				extensionId: 'ext1',
				type: 'modifyHeaders',
				responseHeaders: [
					{ header: 'set-cookie', operation: 'remove' },
					{ header: 'x-keep', operation: 'set', value: 'new' },
				],
			},
		],
		(h) => h === 'set-cookie',
	);
	assert.deepEqual(respRes.lines, [
		['Set-Cookie', 'a=1'],
		['x-keep', 'new'],
	]);
});

test('dnr domains suffixHashes match domainHash of hostSuffixes and binary search handles >5 entries', async () => {
	const {
		bucketKey,
		domainHash,
		hostMatchesLists,
		hostSuffixes,
		sortedDomains,
		suffixHashes,
	} = await loadModules();

	assert.equal(bucketKey('.sub.example.com..'), 'sub.example.com');

	const suffixes = [];
	hostSuffixes('a.b.example.com.', suffixes);
	assert.deepEqual(suffixes, [
		'a.b.example.com',
		'b.example.com',
		'example.com',
		'com',
	]);

	const buf = new Int32Array(8);
	const count = suffixHashes('a.b.example.com.', buf);
	assert.equal(count, suffixes.length);
	for (let i = 0; i < count; i++) {
		assert.equal(buf[i], domainHash(suffixes[suffixes.length - 1 - i]));
	}

	const many = sortedDomains([
		'one.test',
		'two.test',
		'three.test',
		'four.test',
		'five.test',
		'example.com',
		'sub.example.com',
	]);
	assert.equal(
		hostMatchesLists('a.sub.example.com', many, ['example.com']),
		true,
	);
	assert.equal(
		hostMatchesLists('a.sub.example.com', many, ['sub.example.com']),
		false,
	);
});
