import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					applyRequestHeaders,
					applyResponseHeaders,
				} from './src/extensions/dnr/actions.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

function makeHeaderList(entries) {
	const map = new Map(entries);
	return {
		map,
		get: (name) => (map.has(name) ? map.get(name) : null),
		has: (name) => map.has(name),
		set: (name, value) => map.set(name, value),
		delete: (name) => map.delete(name),
	};
}

test('applyRequestHeaders enforces set/append/remove conflicts and append delimiters', () => {
	const headers = makeHeaderList([
		['cookie', 'a=1'],
		['x-drop', 'bye'],
		['accept-language', 'en'],
	]);
	const actions = [
		{
			extensionId: 'ext-1',
			requestHeaders: [
				{ header: 'cookie', operation: 'append', value: 'b=2' },
				{ header: 'x-drop', operation: 'remove' },
				{ header: 'accept-language', operation: 'set', value: 'fr' },
				{ header: 'x-set-only', operation: 'set', value: 'only' },
			],
		},
		{
			extensionId: 'ext-1',
			requestHeaders: [
				// same ext may append after set on an appendable request header
				{ header: 'accept-language', operation: 'append', value: 'en' },
			],
		},
		{
			extensionId: 'ext-2',
			requestHeaders: [
				// blocked: cannot set after append
				{ header: 'cookie', operation: 'set', value: 'c=3' },
				// allowed: append after append from another ext
				{ header: 'cookie', operation: 'append', value: 'd=4' },
				// blocked: cannot set after remove
				{ header: 'x-drop', operation: 'set', value: 'back' },
				// blocked: other ext cannot append after ext-1 set
				{ header: 'accept-language', operation: 'append', value: 'de' },
				// blocked: other ext cannot remove after set
				{ header: 'x-set-only', operation: 'remove' },
			],
		},
	];

	const res = mod.applyRequestHeaders(headers, actions);
	assert.equal(res.applied.length, 3);
	assert.equal(headers.get('cookie'), 'a=1; b=2; d=4');
	assert.equal(headers.has('x-drop'), false);
	assert.equal(headers.get('accept-language'), 'fr, en');
	assert.equal(headers.get('x-set-only'), 'only');
	assert.deepEqual([...res.removed], ['x-drop']);
	assert.equal(res.set.has('x-set-only'), true);
});

test('applyResponseHeaders removes case-insensitively, skips hidden headers, and returns null lines on no-op', () => {
	const original = [
		['Set-Cookie', 'a=1'],
		['set-cookie', 'b=2'],
		['X-Keep', 'ok'],
		['X-Secret', 'hide'],
	];

	const noop = mod.applyResponseHeaders(
		original,
		[
			{
				extensionId: 'ext-1',
				responseHeaders: [
					{ header: 'x-secret', operation: 'remove' },
					{ header: 'x-absent', operation: 'remove' },
				],
			},
		],
		(name) => name === 'x-secret',
	);
	assert.equal(noop.lines, null);
	assert.equal(noop.applied.length, 0);

	const res = mod.applyResponseHeaders(original, [
		{
			extensionId: 'ext-1',
			responseHeaders: [
				{ header: 'set-cookie', operation: 'set', value: 'c=3' },
				{ header: 'x-added', operation: 'append', value: 'yes' },
			],
		},
	]);
	assert.equal(res.applied.length, 1);
	assert.deepEqual(res.lines, [
		['X-Keep', 'ok'],
		['X-Secret', 'hide'],
		['set-cookie', 'c=3'],
		['x-added', 'yes'],
	]);
});
