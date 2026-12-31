import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { ScopedStyleEngine } from './src/vdom/ScopedCSS.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/ScopedCSS.ts ScopedStyleEngine cascade behavioral', () => {
	test('resolves specificity, !important, inline styles, custom properties, @media, and sheet removal', async () => {
		const { VirtualDocument, ScopedStyleEngine } = await loadModules();
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);
		const box = doc.createElement('div');
		box.setAttribute('id', 'hero');
		box.setAttribute('class', 'card');
		body.appendChild(box);

		const engine = new ScopedStyleEngine('cascade-1', {
			width: 1200,
			height: 800,
			colorScheme: 'light',
			mediaType: 'screen',
		});

		const s1 = engine.addStylesheet(`
			/* leading comment */
			:root { --accent: rgb(10, 20, 30); }
			div { color: red; background-color: yellow !important; }
			.card { color: green; }
			#hero { color: var(--accent); padding: 8px; }
			@media (max-width: 600px) { #hero { padding: 2px; } }
		`);

		let style = engine.getComputedStyle(box);
		assert.equal(style.getPropertyValue('color'), 'rgb(10, 20, 30)');
		assert.equal(style.getPropertyValue('background-color'), 'yellow');
		assert.equal(style.getPropertyValue('padding'), '8px');

		// Inline non-important overrides normal author rules, not !important.
		box.setAttribute('style', 'color: purple; background-color: white;');
		style = engine.getComputedStyle(box);
		assert.equal(style.getPropertyValue('color'), 'purple');
		assert.equal(style.getPropertyValue('background-color'), 'yellow');

		// Media env update invalidates computed cache.
		engine.setMediaEnv({ width: 480 });
		style = engine.getComputedStyle(box);
		assert.equal(style.getPropertyValue('padding'), '2px');

		// Removing stylesheet drops its rules cleanly.
		assert.equal(engine.removeStylesheet(s1.sheetId), true);
		assert.equal(engine.removeStylesheet(s1.sheetId), false);
		style = engine.getComputedStyle(box);
		assert.equal(style.getPropertyValue('color'), 'purple');
		assert.equal(style.getPropertyValue('background-color'), 'white');
	});
});
