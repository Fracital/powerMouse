import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements';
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
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('VirtualHTMLSelectElement handles type, size sanitization, selectedIndex, and value', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const select = createHtmlElementForTag(doc, 'select', 800);
	const o1 = createHtmlElementForTag(doc, 'option', 801);
	const o2 = createHtmlElementForTag(doc, 'option', 802);
	o1.value = 'a';
	o2.value = 'b';
	select.appendChild(o1);
	select.appendChild(o2);

	assert.equal(select.type, 'select-one');
	assert.equal(select.size, 0);
	select.size = -5;
	assert.equal(select.size, 0);
	select.size = NaN;
	assert.equal(select.size, 0);
	select.size = 4.9;
	assert.equal(select.size, 4);

	assert.equal(select.selectedIndex, 0);
	assert.equal(select.value, 'a');
	select.value = 'b';
	assert.equal(select.selectedIndex, 1);
	assert.equal(o2.selected, true);

	select.multiple = true;
	assert.equal(select.type, 'select-multiple');
});

test('VirtualHTMLScriptElement and VirtualHTMLLinkElement reflect attributes cleanly', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const script = createHtmlElementForTag(doc, 'script', 810);
	script.src = 'https://cdn.example/app.js';
	script.type = 'module';
	script.defer = true;
	script.noModule = true;
	assert.equal(script.src, 'https://cdn.example/app.js');
	assert.equal(script.type, 'module');
	assert.equal(script.defer, true);
	assert.equal(script.noModule, true);

	const link = createHtmlElementForTag(doc, 'link', 811);
	link.rel = 'preload stylesheet';
	link.href = 'https://cdn.example/site.css';
	assert.equal(link.href, 'https://cdn.example/site.css');
	assert.equal(link.relList.contains('preload'), true);
	assert.equal(link.relList.contains('stylesheet'), true);
	link.disabled = true;
	assert.equal(link.disabled, true);
});
