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

function mapHeaders(init) {
	const m = new Map(init);
	return {
		get: (k) => (m.has(k) ? m.get(k) : null),
		has: (k) => m.has(k),
		set: (k, v) => m.set(k, v),
		delete: (k) => m.delete(k),
	};
}

test('applyRequestHeaders handles set, append delimiter, remove, and cross-extension conflicts', () => {
	const headers = mapHeaders([
		['accept-language', 'en-US'],
		['x-drop', 'old'],
	]);
	const res = mod.applyRequestHeaders(headers, [
		{
			type: 'modifyHeaders',
			extensionId: 'ext-a',
			rulesetId: 'rs',
			ruleId: 1,
			priority: 2,
			rank: 1,
			requestHeaders: [
				{ header: 'accept-language', operation: 'append', value: 'fr' },
				{ header: 'x-drop', operation: 'remove' },
				{ header: 'x-keep', operation: 'set', value: 'first' },
			],
		},
		{
			type: 'modifyHeaders',
			extensionId: 'ext-b',
			rulesetId: 'rs',
			ruleId: 2,
			priority: 1,
			rank: 1,
			requestHeaders: [
				// Conflicts with ext-a's set on x-keep; skipped.
				{ header: 'x-keep', operation: 'set', value: 'second' },
			],
		},
	]);

	assert.equal(headers.get('accept-language'), 'en-US, fr');
	assert.equal(headers.has('x-drop'), false);
	assert.equal(headers.get('x-keep'), 'first');
	assert.equal(res.removed.has('x-drop'), true);
	assert.equal(res.set.has('x-keep'), true);
	assert.equal(res.applied.length, 1);
});

test('applyResponseHeaders removes multiple lines case-insensitively, skips hidden headers, and returns null when unchanged', () => {
	const original = [
		['X-Dup', '1'],
		['content-type', 'text/plain'],
		['x-dup', '2'],
		['x-secret', 'stay'],
	];

	const untouched = mod.applyResponseHeaders(
		original,
		[
			{
				type: 'modifyHeaders',
				extensionId: 'ext-a',
				rulesetId: 'rs',
				ruleId: 1,
				priority: 1,
				rank: 1,
				responseHeaders: [{ header: 'x-secret', operation: 'remove' }],
			},
		],
		(h) => h === 'x-secret',
	);
	assert.equal(untouched.lines, null);
	assert.equal(untouched.applied.length, 0);

	const changed = mod.applyResponseHeaders(original, [
		{
			type: 'modifyHeaders',
			extensionId: 'ext-a',
			rulesetId: 'rs',
			ruleId: 2,
			priority: 2,
			rank: 1,
			responseHeaders: [
				{ header: 'x-dup', operation: 'remove' },
				{ header: 'x-added', operation: 'append', value: 'v1' },
			],
		},
	]);
	assert.deepEqual(changed.lines, [
		['content-type', 'text/plain'],
		['x-secret', 'stay'],
		['x-added', 'v1'],
	]);
	assert.equal(changed.applied.length, 1);
});
