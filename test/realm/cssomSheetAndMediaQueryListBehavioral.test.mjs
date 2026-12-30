import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualCSSStyleSheet,
					evaluateMediaQueryString,
					VirtualMediaQueryList,
				} from './src/vdom/mdnCssomObservers.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualCSSStyleSheet insertRule/deleteRule and media query helpers work accurately', async () => {
	const {
		VirtualCSSStyleSheet,
		evaluateMediaQueryString,
		VirtualMediaQueryList,
	} = await loadModules();

	const sheet = new VirtualCSSStyleSheet();
	const idx = sheet.insertRule('.card { color: red; }', 0);
	assert.equal(idx, 0);
	assert.equal(sheet.cssRules.length, 1);
	sheet.deleteRule(0);
	assert.equal(sheet.cssRules.length, 0);
	assert.throws(() => sheet.deleteRule(5), { name: 'IndexSizeError' });

	const env = {
		width: 1200,
		height: 800,
		colorScheme: 'light',
		mediaType: 'screen',
	};
	assert.equal(evaluateMediaQueryString('(min-width: 1000px)', env), true);
	assert.equal(
		evaluateMediaQueryString('(prefers-color-scheme: dark)', env),
		false,
	);

	const mql = new VirtualMediaQueryList('(min-width: 1000px)', env);
	assert.equal(mql.matches, true);
	let changed = null;
	mql.addEventListener('change', (ev) => {
		changed = ev.matches;
	});
	mql.evaluate({ ...env, width: 600 });
	assert.equal(mql.matches, false);
	assert.equal(changed, false);
});
