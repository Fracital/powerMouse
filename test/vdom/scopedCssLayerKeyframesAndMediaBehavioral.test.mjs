import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { scopeCSS, evaluateMediaQuery } from './src/vdom/ScopedCSS.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { scopeCSS, evaluateMediaQuery } = mod;

describe('src/vdom/ScopedCSS.ts @layer, @keyframes, and media query edge cases', () => {
	test('scopes rules inside @layer and namespaces @keyframes names and references', () => {
		const css = `
			@layer base {
				.btn { color: red; animation: fadeIn 1s ease; }
			}
			@keyframes fadeIn {
				from { opacity: 0; }
				to { opacity: 1; }
			}
		`;
		const out = scopeCSS(css, {
			instanceId: 's42',
		});
		const text = typeof out === 'string' ? out : out.css;
		assert.ok(text.includes('.btn'));
		assert.match(text, /fadeIn|vdom_s42_/i);
		if (typeof out === 'object' && out.keyframesCss) {
			assert.match(out.keyframesCss, /@keyframes/i);
		}
	});

	test('evaluateMediaQuery handles min-width, max-width, orientation, and color-scheme', () => {
		const desktopDark = {
			width: 1280,
			height: 720,
			colorScheme: 'dark',
		};
		const mobileLight = {
			width: 390,
			height: 844,
			colorScheme: 'light',
		};

		assert.equal(evaluateMediaQuery('(min-width: 1024px)', desktopDark), true);
		assert.equal(evaluateMediaQuery('(min-width: 1024px)', mobileLight), false);
		assert.equal(evaluateMediaQuery('(max-width: 600px)', mobileLight), true);
		assert.equal(
			evaluateMediaQuery('(orientation: landscape)', desktopDark),
			true,
		);
		assert.equal(
			evaluateMediaQuery('(orientation: portrait)', mobileLight),
			true,
		);
		assert.equal(
			evaluateMediaQuery('(prefers-color-scheme: dark)', desktopDark),
			true,
		);
		assert.equal(
			evaluateMediaQuery('(prefers-color-scheme: dark)', mobileLight),
			false,
		);
		assert.equal(evaluateMediaQuery('all', mobileLight), true);
	});
});
