import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadCssom() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/vdom/mdnCssomObservers.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const api = loadCssom();

test('mdnCssomObservers normalizes camel/kebab CSS property names including vendor prefixes', () => {
	assert.equal(api.camelToKebabCSS('--myVar'), '--myVar');
	assert.equal(api.camelToKebabCSS('cssFloat'), 'float');
	assert.equal(api.camelToKebabCSS('backgroundColor'), 'background-color');
	assert.equal(api.camelToKebabCSS('webkitTransform'), '-webkit-transform');
	assert.equal(api.camelToKebabCSS('backgroundColor'), 'background-color');

	assert.equal(api.kebabToCamelCSS('--my-var'), '--my-var');
	assert.equal(api.kebabToCamelCSS('float'), 'cssFloat');
	assert.equal(api.kebabToCamelCSS('background-color'), 'backgroundColor');
	assert.equal(api.kebabToCamelCSS('-ms-flex'), 'msFlex');
});

test('VirtualCSSStyleDeclaration, VirtualCSSStyleSheet, VirtualCSS, and evaluateMediaQueryString behave cleanly', () => {
	const style = new api.VirtualCSSStyleDeclaration();
	style.setProperty('color', 'red', 'important');
	style.setProperty('margin-top', '4px');
	assert.equal(style.getPropertyValue('color'), 'red');
	assert.equal(style.getPropertyPriority('color'), 'important');
	assert.equal(style.getPropertyValue('margin-top'), '4px');
	assert.equal(style.length, 2);
	assert.equal(style.removeProperty('color'), 'red');
	assert.equal(style.getPropertyValue('color'), '');
	assert.equal(style.length, 1);

	const sheet = new api.VirtualCSSStyleSheet();
	sheet.replaceSync(
		'.a { color: blue; } @media (min-width: 500px) { .b { display: block; } }',
	);
	assert.equal(sheet.cssRules.length, 2);
	assert.equal(sheet.insertRule('.c { opacity: 0.5; }', 0), 0);
	assert.equal(sheet.cssRules.length, 3);
	sheet.deleteRule(0);
	assert.equal(sheet.cssRules.length, 2);

	assert.equal(api.VirtualCSS.escape('a.b#c'), 'a\\.b\\#c');
	assert.equal(api.VirtualCSS.supports('display', 'grid'), true);

	assert.equal(
		api.evaluateMediaQueryString('(min-width: 600px)', {
			width: 800,
			height: 600,
		}),
		true,
	);
	assert.equal(
		api.evaluateMediaQueryString('(min-width: 1000px)', {
			width: 800,
			height: 600,
		}),
		false,
	);
});
