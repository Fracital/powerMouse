import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { indexRule } from './src/extensions/dnr/indexRule.ts';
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
const baseCtx = {
	extensionId: 'a'.repeat(32),
	extensionBase: `chrome-extension://${'a'.repeat(32)}/`,
	extensionOrigin: `chrome-extension://${'a'.repeat(32)}`,
	session: false,
};

test('indexRule validates modifyHeaders names, values, and empty lists', () => {
	const cases = [
		[
			{
				id: 1,
				action: { type: 'modifyHeaders', requestHeaders: [] },
				condition: {},
			},
			'ERROR_EMPTY_MODIFY_REQUEST_HEADERS_LIST',
		],
		[
			{
				id: 2,
				action: { type: 'modifyHeaders', responseHeaders: [] },
				condition: {},
			},
			'ERROR_EMPTY_MODIFY_RESPONSE_HEADERS_LIST',
		],
		[
			{
				id: 3,
				action: {
					type: 'modifyHeaders',
					requestHeaders: [{ header: 'bad name', operation: 'remove' }],
				},
				condition: {},
			},
			'ERROR_INVALID_HEADER_TO_MODIFY_NAME',
		],
		[
			{
				id: 4,
				action: {
					type: 'modifyHeaders',
					responseHeaders: [
						{ header: 'x-ok', operation: 'set', value: 'bad\r\nval' },
					],
				},
				condition: {},
			},
			'ERROR_INVALID_HEADER_TO_MODIFY_VALUE',
		],
	];

	for (const [rule, expected] of cases) {
		const res = mod.indexRule(rule, baseCtx);
		assert.equal(res.ok, false, `expected ${expected}`);
		assert.equal(res.error, expected);
	}
});

test('indexRule validates responseHeaders matching names/values and allows value-scoped excluded overlap', () => {
	const cases = [
		[
			{
				id: 1,
				action: { type: 'block' },
				condition: { responseHeaders: [{ header: 'bad:name' }] },
			},
			'ERROR_INVALID_MATCHING_RESPONSE_HEADER_NAME',
		],
		[
			{
				id: 2,
				action: { type: 'block' },
				condition: { excludedResponseHeaders: [{ header: 'bad/name' }] },
			},
			'ERROR_INVALID_MATCHING_EXCLUDED_RESPONSE_HEADER_NAME',
		],
		[
			{
				id: 3,
				action: { type: 'block' },
				condition: {
					responseHeaders: [{ header: 'x-a', values: ['ok\nno'] }],
				},
			},
			'ERROR_INVALID_MATCHING_RESPONSE_HEADER_VALUE',
		],
	];

	for (const [rule, expected] of cases) {
		const res = mod.indexRule(rule, baseCtx);
		assert.equal(res.ok, false, `expected ${expected}`);
		assert.equal(res.error, expected);
	}

	const allowedOverlap = mod.indexRule(
		{
			id: 4,
			action: { type: 'block' },
			condition: {
				responseHeaders: [{ header: 'x-a' }],
				excludedResponseHeaders: [{ header: 'X-A', values: ['safe'] }],
			},
		},
		baseCtx,
	);
	assert.equal(allowedOverlap.ok, true);
});
