import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCssWasm() {
	const out = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/scopedCssWasm.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

const defaultResolveUrl = (raw, base) => {
	try {
		return base ? new URL(raw, base).href : raw;
	} catch {
		return raw;
	}
};
const isUnsafeCssUrl = (raw) =>
	raw.trim().toLowerCase().startsWith('javascript:');
const parseFallback = () => [{ kind: 'rule' }];

test('scopedCssWasm respects setScopedCssWasmEnabled toggle and restores ready state', async () => {
	const { setScopedCssWasmEnabled, isScopedCssWasmReady, scopeCssWithWasm } =
		await loadScopedCssWasm();

	try {
		setScopedCssWasmEnabled(false);
		assert.equal(isScopedCssWasmReady(), false);
		assert.equal(
			scopeCssWithWasm(
				'.a { color: red; }',
				{ instanceId: 'inst-off' },
				'[data-s="inst-off"]',
				defaultResolveUrl,
				isUnsafeCssUrl,
				parseFallback,
			),
			null,
		);

		setScopedCssWasmEnabled(true);
		const res = scopeCssWithWasm(
			'.a { color: red; }',
			{ instanceId: 'inst-on' },
			'[data-s="inst-on"]',
			defaultResolveUrl,
			isUnsafeCssUrl,
			parseFallback,
		);
		assert.ok(res);
		assert.equal(isScopedCssWasmReady(), true);
		assert.match(res.css, /color:\s*red/);
	} finally {
		setScopedCssWasmEnabled(true);
	}
});

test('scopeCssWithWasm strips comments, collects @import, resolves url(), and scopes @media rules', async () => {
	const { scopeCssWithWasm } = await loadScopedCssWasm();

	const css = `
		/* header comment */
		@import url("base.css");
		.card { background: url("/img/bg.png"); color: green; }
		@media (min-width: 600px) { .card { display: flex; } }
	`;
	const res = scopeCssWithWasm(
		css,
		{
			instanceId: 'sc1',
			baseUrl: 'https://site.test/styles/app.css',
		},
		'[data-s="sc1"]',
		defaultResolveUrl,
		isUnsafeCssUrl,
		parseFallback,
	);
	assert.ok(res);
	assert.equal(res.css.includes('header comment'), false);
	assert.deepEqual(res.imports, ['https://site.test/styles/base.css']);
	assert.match(res.css, /https:\/\/site\.test\/img\/bg\.png/);
	assert.match(res.css, /@media/);
	assert.match(res.css, /display:\s*flex/);
	assert.equal(res.hasMediaRules, true);
	assert.deepEqual(res.rules, [{ kind: 'rule' }]);
});
