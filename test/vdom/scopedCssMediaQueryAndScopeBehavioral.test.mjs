import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/vdom/ScopedCSS.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { evaluateMediaQuery, scopeCSS } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#scoped-css-mq-w762`
);

const DESKTOP_DARK = {
	width: 1024,
	height: 768,
	devicePixelRatio: 2,
	colorScheme: 'dark',
	reducedMotion: 'no-preference',
	mediaType: 'screen',
};

test('evaluateMediaQuery covers media types, negation, ranges, preferences, resolution, and lists', () => {
	assert.equal(evaluateMediaQuery('', DESKTOP_DARK), true);
	assert.equal(evaluateMediaQuery('all', DESKTOP_DARK), true);
	assert.equal(evaluateMediaQuery('screen', DESKTOP_DARK), true);
	assert.equal(evaluateMediaQuery('only screen', DESKTOP_DARK), true);
	assert.equal(evaluateMediaQuery('print', DESKTOP_DARK), false);

	assert.equal(evaluateMediaQuery('not print', DESKTOP_DARK), true);
	assert.equal(evaluateMediaQuery('not screen', DESKTOP_DARK), false);
	assert.equal(
		evaluateMediaQuery('not (max-width: 500px)', DESKTOP_DARK),
		true,
	);
	assert.equal(
		evaluateMediaQuery('not screen and (min-width: 2000px)', DESKTOP_DARK),
		true,
	);

	assert.equal(evaluateMediaQuery('(min-width: 800px)', DESKTOP_DARK), true);
	assert.equal(evaluateMediaQuery('(max-width: 800px)', DESKTOP_DARK), false);
	assert.equal(evaluateMediaQuery('(width >= 1024px)', DESKTOP_DARK), true);
	assert.equal(evaluateMediaQuery('(width < 1024px)', DESKTOP_DARK), false);
	assert.equal(
		evaluateMediaQuery('(600px <= width <= 1200px)', DESKTOP_DARK),
		true,
	);

	assert.equal(
		evaluateMediaQuery('(prefers-color-scheme: dark)', DESKTOP_DARK),
		true,
	);
	assert.equal(
		evaluateMediaQuery('(prefers-color-scheme: light)', DESKTOP_DARK),
		false,
	);
	assert.equal(
		evaluateMediaQuery('(orientation: landscape)', DESKTOP_DARK),
		true,
	);
	assert.equal(
		evaluateMediaQuery('(orientation: portrait)', DESKTOP_DARK),
		false,
	);
	assert.equal(
		evaluateMediaQuery('(min-resolution: 2dppx)', DESKTOP_DARK),
		true,
	);
	assert.equal(
		evaluateMediaQuery('(min-resolution: 3dppx)', DESKTOP_DARK),
		false,
	);
	assert.equal(
		evaluateMediaQuery('print, (min-width: 1000px)', DESKTOP_DARK),
		true,
	);
	assert.equal(
		evaluateMediaQuery('print, (max-width: 500px)', DESKTOP_DARK),
		false,
	);
});

test('scopeCSS renames keyframes, converts rem to --vdom-rem, and scopes html/body selectors', () => {
	const css = `
@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
html { font-size: 16px; }
body { margin: 1.5rem; animation: fadeIn 0.3s ease; }
`;
	const result = scopeCSS(css, { instanceId: 'tab-762' });
	assert.ok(result.css.includes('--vdom-rem'));
	assert.ok(!/^\s*html\s*\{/m.test(result.css));
	assert.ok(!/^\s*body\s*\{/m.test(result.css));
	const kfMatch = /@keyframes\s+([^\s{]+)/.exec(result.css);
	assert.ok(kfMatch, 'expected rewritten @keyframes rule');
	assert.notEqual(kfMatch[1], 'fadeIn');
	assert.ok(result.css.includes(`animation: ${kfMatch[1]} 0.3s ease`));
});
