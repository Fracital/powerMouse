import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadCssom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualCSSStyleSheet,
					VirtualFontFace,
					VirtualFontFaceSet,
				} from './src/vdom/mdnCssomObservers.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { VirtualCSSStyleSheet, VirtualFontFace, VirtualFontFaceSet } =
	await loadCssom();

describe('mdnCssomObservers stylesheet, style rule, and font face edges', () => {
	test('VirtualCSSStyleSheet enforces insertRule/deleteRule bounds and replaceSync', () => {
		const sheet = new VirtualCSSStyleSheet();
		assert.equal(sheet.cssRules.length, 0);

		const idx = sheet.insertRule('.a { color: red; }', 0);
		assert.equal(idx, 0);
		assert.equal(sheet.cssRules.length, 1);

		assert.throws(
			() => sheet.insertRule('.b { color: blue; }', 5),
			(err) => err instanceof DOMException && err.name === 'IndexSizeError',
		);
		assert.throws(
			() => sheet.insertRule('not a valid rule', 0),
			(err) => err instanceof DOMException && err.name === 'SyntaxError',
		);

		assert.throws(
			() => sheet.deleteRule(2),
			(err) => err instanceof DOMException && err.name === 'IndexSizeError',
		);
		sheet.deleteRule(0);
		assert.equal(sheet.cssRules.length, 0);

		sheet.replaceSync('.x { margin: 0; } .y { padding: 4px; }');
		assert.equal(sheet.cssRules.length, 2);
		assert.equal(sheet.cssRules[0].selectorText, '.x');
		assert.equal(sheet.cssRules[1].selectorText, '.y');
	});

	test('VirtualCSSStyleRule setProperty handles IMPORTANT, bogus priority, and removeProperty', () => {
		const sheet = new VirtualCSSStyleSheet();
		sheet.insertRule('.card { color: black; }', 0);
		const rule = sheet.cssRules[0];

		rule.style.setProperty('color', 'red', 'IMPORTANT');
		assert.equal(rule.style.getPropertyValue('color'), 'red');
		assert.equal(rule.style.getPropertyPriority('color'), 'important');

		// Non-important bogus priority is ignored and leaves the previous value intact
		rule.style.setProperty('color', 'blue', 'bogus');
		assert.equal(rule.style.getPropertyValue('color'), 'red');
		assert.equal(rule.style.getPropertyPriority('color'), 'important');

		rule.style.setProperty('color', 'green', '');
		assert.equal(rule.style.getPropertyValue('color'), 'green');
		assert.equal(rule.style.getPropertyPriority('color'), '');

		const removed = rule.style.removeProperty('color');
		assert.equal(removed, 'green');
		assert.equal(rule.style.getPropertyValue('color'), '');
		assert.equal(rule.style.getPropertyPriority('color'), '');
	});

	test('VirtualFontFace and VirtualFontFaceSet manage descriptors, load status, and set ops', async () => {
		const face = new VirtualFontFace('Demo', 'url(/demo.woff2)', {
			weight: '700',
			style: 'italic',
		});
		assert.equal(face.family, 'Demo');
		assert.equal(face.weight, '700');
		assert.equal(face.style, 'italic');
		assert.equal(face.status, 'unloaded');

		await face.load();
		assert.equal(face.status, 'loaded');

		const set = new VirtualFontFaceSet();
		set.add(face);
		assert.equal(set.size, 1);
		assert.equal(set.has(face), true);
		assert.equal(await set.ready, set);

		assert.equal(set.delete(face), true);
		assert.equal(set.size, 0);
		set.add(face);
		set.clear();
		assert.equal(set.size, 0);
	});
});
