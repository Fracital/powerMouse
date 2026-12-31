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
const extId = 'a'.repeat(32);
const baseCtx = {
	extensionId: extId,
	extensionBase: `chrome-extension://${extId}/`,
	extensionOrigin: `chrome-extension://${extId}`,
	session: false,
};

const rule = (action, condition, extra = {}) => ({
	id: 42,
	priority: 2,
	action,
	condition,
	...extra,
});

test('indexRule validates redirect extensionPath, transform fields, and regexFilter errors', () => {
	const cases = [
		[
			rule(
				{
					type: 'redirect',
					redirect: { extensionPath: 'no-leading-slash.html' },
				},
				{},
			),
			'ERROR_INVALID_EXTENSION_PATH',
		],
		[
			rule({ type: 'redirect', redirect: { url: 'not a valid url' } }, {}),
			'ERROR_INVALID_REDIRECT_URL',
		],
		[
			rule(
				{ type: 'redirect', redirect: { transform: { scheme: 'data' } } },
				{},
			),
			'ERROR_INVALID_TRANSFORM_SCHEME',
		],
		[
			rule(
				{ type: 'redirect', redirect: { transform: { port: '99999' } } },
				{},
			),
			'ERROR_INVALID_TRANSFORM_PORT',
		],
		[
			rule(
				{
					type: 'redirect',
					redirect: { transform: { query: 'missing-qmark' } },
				},
				{},
			),
			'ERROR_INVALID_TRANSFORM_QUERY',
		],
		[
			rule(
				{
					type: 'redirect',
					redirect: { transform: { fragment: 'missing-hash' } },
				},
				{},
			),
			'ERROR_INVALID_TRANSFORM_FRAGMENT',
		],
		[rule({ type: 'block' }, { regexFilter: '' }), 'ERROR_EMPTY_REGEX_FILTER'],
		[
			rule({ type: 'block' }, { regexFilter: 'caf\u00e9' }),
			'ERROR_NON_ASCII_REGEX_FILTER',
		],
		[
			rule({ type: 'block' }, { regexFilter: '(unclosed' }),
			'ERROR_INVALID_REGEX_FILTER',
		],
	];

	for (const [input, expected] of cases) {
		const res = mod.indexRule(input, baseCtx);
		assert.equal(res.ok, false, `expected ${expected}`);
		assert.equal(res.error, expected);
	}
});

test('indexRule indexes valid transform, extensionPath redirect, and regexFilter rules', () => {
	const tr = mod.indexRule(
		rule(
			{
				type: 'redirect',
				redirect: {
					transform: {
						scheme: 'https',
						port: '',
						query: '?ok=1',
						fragment: '#top',
					},
				},
			},
			{ urlFilter: '||example.com^' },
		),
		baseCtx,
	);
	assert.equal(tr.ok, true);
	assert.equal(tr.rule.action, 'redirect');
	assert.equal(tr.rule.transform.clearPort, true);
	assert.equal(tr.rule.transform.query, 'ok=1');
	assert.equal(tr.rule.transform.fragment, 'top');

	const extRedirect = mod.indexRule(
		rule(
			{ type: 'redirect', redirect: { extensionPath: '/blocked.html' } },
			{
				regexFilter: '^https://ads\\.test/.*',
				isUrlFilterCaseSensitive: false,
			},
		),
		baseCtx,
	);
	assert.equal(extRedirect.ok, true);
	assert.equal(
		extRedirect.rule.redirectUrl,
		`chrome-extension://${extId}/blocked.html`,
	);
	assert.ok(extRedirect.rule.regex);
});
