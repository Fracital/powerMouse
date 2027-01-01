import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadCssom() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/vdom/mdnCssomObservers.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('VirtualCSSStyleDeclaration: CSSOM string methods ASCII-lowercase non-custom properties', async () => {
	const { VirtualCSSStyleDeclaration } = await loadCssom();
	const s = new VirtualCSSStyleDeclaration();

	// E2180: mixed-case standard property
	s.setProperty('Color', 'red', 'important');
	assert.equal(s.cssText, 'color: red !important;');
	assert.equal(s.getPropertyValue('color'), 'red');
	assert.equal(s.getPropertyValue('COLOR'), 'red');
	assert.equal(s.getPropertyPriority('color'), 'important');
	assert.equal(s.getPropertyPriority('CoLoR'), 'important');

	// E2181: uppercase hyphenated standard property
	s.setProperty('BACKGROUND-COLOR', 'blue');
	assert.equal(s.getPropertyValue('background-color'), 'blue');
	assert.equal(s.getPropertyValue('Background-Color'), 'blue');
	assert.equal(s.cssText, 'color: red !important; background-color: blue;');

	// removeProperty ASCII-lowercases standard property names
	assert.equal(s.removeProperty('BACKGROUND-COLOR'), 'blue');
	assert.equal(s.getPropertyValue('background-color'), '');

	// Custom properties (--*) preserve case
	s.setProperty('--MyVar', '10px');
	assert.equal(s.getPropertyValue('--MyVar'), '10px');
	assert.equal(s.getPropertyValue('--myvar'), '');
	assert.equal(s.removeProperty('--MyVar'), '10px');

	// JS Proxy property access still uses camelToKebabCSS
	s.backgroundColor = 'green';
	assert.equal(s.getPropertyValue('background-color'), 'green');
	assert.equal(s.backgroundColor, 'green');
});
