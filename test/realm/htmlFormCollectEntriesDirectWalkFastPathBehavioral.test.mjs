import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag, collectFormEntries } from './src/vdom/mdnHtmlElements.ts';
			`,
			resolveDir: resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('collectFormEntries walks directly with tag guard and preserves order, form= association, submitter, and disabled filtering', async () => {
	const { VirtualDocument, createHtmlElementForTag, collectFormEntries } =
		await loadVdom();
	const doc = new VirtualDocument();
	const html = createHtmlElementForTag(doc, 'html');
	const body = createHtmlElementForTag(doc, 'body');
	html.appendChild(body);
	doc.appendChild(html);

	const form = createHtmlElementForTag(doc, 'form');
	form.id = 'f1';
	body.appendChild(form);

	const wrap = createHtmlElementForTag(doc, 'div');
	const inp = createHtmlElementForTag(doc, 'input');
	inp.setAttribute('name', 'user');
	inp.value = 'alice';
	wrap.appendChild(inp);

	const dis = createHtmlElementForTag(doc, 'input');
	dis.setAttribute('name', 'skip');
	dis.setAttribute('disabled', '');
	dis.value = 'nope';
	wrap.appendChild(dis);

	const ta = createHtmlElementForTag(doc, 'textarea');
	ta.setAttribute('name', 'bio');
	ta.value = 'hi';
	wrap.appendChild(ta);

	const sel = createHtmlElementForTag(doc, 'select');
	sel.setAttribute('name', 'role');
	const o1 = createHtmlElementForTag(doc, 'option');
	o1.value = 'dev';
	o1.selected = true;
	sel.appendChild(o1);
	wrap.appendChild(sel);

	const btn = createHtmlElementForTag(doc, 'button');
	btn.setAttribute('name', 'act');
	btn.setAttribute('value', 'save');
	wrap.appendChild(btn);

	form.appendChild(wrap);

	// External input associated via form="f1"
	const ext = createHtmlElementForTag(doc, 'input');
	ext.setAttribute('name', 'ext');
	ext.setAttribute('form', 'f1');
	ext.value = 'outside';
	body.appendChild(ext);

	// Decoy non-control noise
	for (let i = 0; i < 30; i++) {
		body.appendChild(createHtmlElementForTag(doc, 'span'));
	}

	assert.deepEqual(collectFormEntries(form, btn), [
		['user', 'alice'],
		['bio', 'hi'],
		['role', 'dev'],
		['act', 'save'],
		['ext', 'outside'],
	]);
});
