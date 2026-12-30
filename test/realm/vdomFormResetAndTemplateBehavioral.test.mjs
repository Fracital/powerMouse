import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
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

test('HTMLFormElement reset, input checked/disabled, and select/option selection semantics work accurately', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const form = createHtmlElementForTag(doc, 'form');

	const text = createHtmlElementForTag(doc, 'input');
	text.setAttribute('name', 'user');
	text.setAttribute('value', 'initial');
	text.value = 'changed';
	assert.equal(text.value, 'changed');

	const check = createHtmlElementForTag(doc, 'input');
	check.setAttribute('type', 'checkbox');
	check.setAttribute('name', 'agree');
	assert.equal(check.checked, false);
	check.checked = true;
	assert.equal(check.checked, true);

	const dis = createHtmlElementForTag(doc, 'input');
	dis.setAttribute('name', 'locked');
	dis.disabled = true;
	assert.equal(dis.hasAttribute('disabled'), true);
	dis.disabled = false;
	assert.equal(dis.hasAttribute('disabled'), false);

	const sel = createHtmlElementForTag(doc, 'select');
	const o1 = createHtmlElementForTag(doc, 'option');
	o1.value = 'one';
	const o2 = createHtmlElementForTag(doc, 'option');
	o2.value = 'two';
	o2.setAttribute('selected', '');
	sel.appendChild(o1);
	sel.appendChild(o2);
	assert.equal(sel.value, 'two');

	form.append(text, check, dis, sel);
	assert.equal(text.form, form);
	assert.equal(sel.form, form);

	form.reset();
	assert.equal(text.value, 'initial');
	assert.equal(check.checked, false);
	assert.equal(sel.value, 'two');
});

test('template content fragment isolates children from the light DOM', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const tpl = createHtmlElementForTag(doc, 'template');
	const inner = doc.createElement('p');
	inner.textContent = 'inert';
	tpl.content.appendChild(inner);

	assert.equal(tpl.childNodes.length, 0);
	assert.equal(tpl.content.childNodes.length, 1);
	assert.equal(tpl.content.firstChild.textContent, 'inert');
});
