import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadActions() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					applyRequestHeaders,
					applyResponseHeaders,
					upgradeUrl,
				} from './src/extensions/dnr/actions.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

function makeHeaders(init = {}) {
	const map = new Map(
		Object.entries(init).map(([k, v]) => [k.toLowerCase(), v]),
	);
	return {
		get: (n) => map.get(n.toLowerCase()) ?? null,
		has: (n) => map.has(n.toLowerCase()),
		set: (n, v) => map.set(n.toLowerCase(), v),
		delete: (n) => map.delete(n.toLowerCase()),
	};
}

test('upgradeUrl upgrades http and ftp to https and rejects other schemes', async () => {
	const { upgradeUrl } = await loadActions();
	assert.equal(
		upgradeUrl(new URL('http://example.test/p?a=1#h')),
		'https://example.test/p?a=1#h',
	);
	assert.equal(
		upgradeUrl(new URL('ftp://files.test/a/b')),
		'https://files.test/a/b',
	);
	assert.equal(upgradeUrl(new URL('https://example.test/')), null);
	assert.equal(upgradeUrl(new URL('ws://example.test/sock')), null);
	assert.equal(upgradeUrl(new URL('data:text/plain,hi')), null);
});

test('applyRequestHeaders enforces remove/set/append conflict rules and applied tracking', async () => {
	const { applyRequestHeaders } = await loadActions();

	// Removing an absent header records the op but does not count action as applied.
	const h1 = makeHeaders({ accept: 'text/html' });
	const res1 = applyRequestHeaders(h1, [
		{
			extensionId: 'ext-1',
			requestHeaders: [{ header: 'x-missing', operation: 'remove' }],
		},
		{
			extensionId: 'ext-2',
			requestHeaders: [
				{ header: 'x-missing', operation: 'set', value: 'blocked' },
			],
		},
	]);
	assert.equal(res1.applied.length, 0);
	assert.equal(h1.get('x-missing'), null);

	// set allows append from same extensionId, blocks append from another extensionId.
	const h2 = makeHeaders({ cookie: 'a=1' });
	const setAction = {
		extensionId: 'ext-a',
		requestHeaders: [{ header: 'cookie', operation: 'set', value: 'b=2' }],
	};
	const sameAppend = {
		extensionId: 'ext-a',
		requestHeaders: [{ header: 'cookie', operation: 'append', value: 'c=3' }],
	};
	const otherAppend = {
		extensionId: 'ext-b',
		requestHeaders: [{ header: 'cookie', operation: 'append', value: 'd=4' }],
	};
	const res2 = applyRequestHeaders(h2, [setAction, sameAppend, otherAppend]);
	assert.deepEqual(res2.applied, [setAction, sameAppend]);
	assert.equal(h2.get('cookie'), 'b=2; c=3');
	assert.equal(res2.set.has('cookie'), true);

	// append allows subsequent append, blocks set.
	const h3 = makeHeaders({ accept: 'text/html' });
	const app1 = {
		extensionId: 'ext-1',
		requestHeaders: [
			{ header: 'accept', operation: 'append', value: 'text/plain' },
		],
	};
	const app2 = {
		extensionId: 'ext-2',
		requestHeaders: [
			{ header: 'accept', operation: 'append', value: 'application/json' },
		],
	};
	const blockedSet = {
		extensionId: 'ext-3',
		requestHeaders: [{ header: 'accept', operation: 'set', value: '*/*' }],
	};
	const res3 = applyRequestHeaders(h3, [app1, app2, blockedSet]);
	assert.deepEqual(res3.applied, [app1, app2]);
	assert.equal(h3.get('accept'), 'text/html, text/plain, application/json');
});

test('applyResponseHeaders respects hidden predicate, removes duplicates case-insensitively, and leaves original untouched', async () => {
	const { applyResponseHeaders } = await loadActions();

	const original = [
		['X-Dup', '1'],
		['Content-Type', 'text/plain'],
		['x-dup', '2'],
		['X-Secret', 'keep'],
	];

	// Removing absent header and skipping hidden header leaves lines null.
	const noop = applyResponseHeaders(
		original,
		[
			{
				extensionId: 'ext-1',
				responseHeaders: [
					{ header: 'x-absent', operation: 'remove' },
					{ header: 'x-secret', operation: 'remove' },
				],
			},
		],
		(h) => h === 'x-secret',
	);
	assert.equal(noop.lines, null);
	assert.equal(noop.applied.length, 0);

	// set removes all case-insensitive duplicates and appends new entry; append preserves prior lines.
	const res = applyResponseHeaders(
		original,
		[
			{
				extensionId: 'ext-1',
				responseHeaders: [{ header: 'x-dup', operation: 'set', value: 'new' }],
			},
			{
				extensionId: 'ext-1',
				responseHeaders: [
					{ header: 'x-dup', operation: 'append', value: 'more' },
				],
			},
		],
		(h) => h === 'x-secret',
	);
	assert.equal(res.applied.length, 2);
	assert.deepEqual(res.lines, [
		['Content-Type', 'text/plain'],
		['X-Secret', 'keep'],
		['x-dup', 'new'],
		['x-dup', 'more'],
	]);
	// Original array is never mutated.
	assert.equal(original.length, 4);
	assert.deepEqual(original[0], ['X-Dup', '1']);
});
