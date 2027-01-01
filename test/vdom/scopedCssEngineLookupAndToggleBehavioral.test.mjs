import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const vdomEntry = path.resolve('src/vdom/VirtualDOM.ts');
	const cssEntry = path.resolve('src/vdom/ScopedCSS.ts');
	const res = await esbuild.build({
		stdin: {
			contents: [
				`export { VirtualDocument } from ${JSON.stringify(vdomEntry)};`,
				`export { ScopedStyleEngine } from ${JSON.stringify(cssEntry)};`,
			].join('\n'),
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/ScopedCSS.ts ScopedStyleEngine lookup and toggle updates', () => {
	it('computes styles from indexed rules and invalidates cleanly on ancestor class toggle', async () => {
		const { VirtualDocument, ScopedStyleEngine } = await loadModules();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		doc.parseHTML(
			'<html><body><div id="wrap"><span class="target">hi</span></div></body></html>',
		);

		const engine = new ScopedStyleEngine({ instanceId: 'w768' });
		const rules = [];
		for (let i = 0; i < 60; i++) {
			rules.push(`.unrelated-${i} { color: rgb(${i}, 0, 0); }`);
		}
		rules.push('.target { color: rgb(10, 20, 30); }');
		rules.push('.active .target { color: rgb(200, 100, 50); }');
		engine.addStylesheet(rules.join('\n'));

		const wrap = doc.getElementById('wrap');
		const target = doc.querySelector('.target');

		const before1 = engine.getComputedStyle(target);
		const before2 = engine.getComputedStyle(target);
		assert.equal(before1.getPropertyValue('color'), 'rgb(10, 20, 30)');
		assert.equal(before2.getPropertyValue('color'), 'rgb(10, 20, 30)');

		wrap.classList.add('active');
		const afterAdd = engine.getComputedStyle(target);
		assert.equal(afterAdd.getPropertyValue('color'), 'rgb(200, 100, 50)');

		wrap.classList.remove('active');
		const afterRemove = engine.getComputedStyle(target);
		assert.equal(afterRemove.getPropertyValue('color'), 'rgb(10, 20, 30)');
	});

	it('respects sheet removal and re-addition across cache hits', async () => {
		const { VirtualDocument, ScopedStyleEngine } = await loadModules();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		doc.parseHTML('<html><body><p class="note">text</p></body></html>');

		const engine = new ScopedStyleEngine({ instanceId: 'w768b' });
		const { sheetId } = engine.addStylesheet(
			'.note { display: inline-block; }',
		);
		const note = doc.querySelector('.note');

		assert.equal(
			engine.getComputedStyle(note).getPropertyValue('display'),
			'inline-block',
		);
		engine.removeStylesheet(sheetId);
		assert.notEqual(
			engine.getComputedStyle(note).getPropertyValue('display'),
			'inline-block',
		);
		engine.addStylesheet('.note { display: flex; }');
		assert.equal(
			engine.getComputedStyle(note).getPropertyValue('display'),
			'flex',
		);
	});
});
