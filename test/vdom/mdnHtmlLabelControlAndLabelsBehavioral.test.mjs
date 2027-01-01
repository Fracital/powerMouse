import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
export { VirtualDocument } from './VirtualDOM.ts';
export { createHtmlElementForTag } from './mdnHtmlElements.ts';
`,
			resolveDir: path.join(ROOT, 'src/vdom'),
			loader: 'ts',
			sourcefile: 'labelTestEntry.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('HTMLLabelElement.control and labelable .labels follow WHATWG HTML semantics', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument('https://example.com/');
	const html = createHtmlElementForTag(doc, 'html');
	const body = createHtmlElementForTag(doc, 'body');
	html.appendChild(body);
	doc.appendChild(html);

	// 1. for= attribute lookup (single + multiple labels in tree order)
	const inp = createHtmlElementForTag(doc, 'input');
	inp.setAttribute('id', 'email');
	inp.setAttribute('type', 'email');

	const lbl1 = createHtmlElementForTag(doc, 'label');
	lbl1.setAttribute('for', 'email');
	lbl1.textContent = 'Email';

	const lbl2 = createHtmlElementForTag(doc, 'label');
	lbl2.setAttribute('for', 'email');
	lbl2.textContent = 'Confirm email';

	// 2. Wrapped descendant control (also included in .labels in tree order)
	const lblWrap = createHtmlElementForTag(doc, 'label');
	const wrapper = createHtmlElementForTag(doc, 'span');
	wrapper.appendChild(inp);
	lblWrap.appendChild(wrapper);

	body.appendChild(lbl1);
	body.appendChild(lblWrap);
	body.appendChild(lbl2);

	assert.equal(lbl1.htmlFor, 'email');
	assert.equal(lbl1.control, inp);
	assert.equal(lbl2.control, inp);
	assert.equal(lblWrap.control, inp);
	assert.deepEqual(inp.labels, [lbl1, lblWrap, lbl2]);

	// 3. Nested wrapped label resolves first labelable descendant
	const lblSelect = createHtmlElementForTag(doc, 'label');
	const select = createHtmlElementForTag(doc, 'select');
	const div = createHtmlElementForTag(doc, 'div');
	div.appendChild(select);
	lblSelect.appendChild(div);
	body.appendChild(lblSelect);
	assert.equal(lblSelect.control, select);
	assert.deepEqual(select.labels, [lblSelect]);

	// 4. Non-labelable element excluded for both for= and descendant
	const nonLabelable = createHtmlElementForTag(doc, 'div');
	nonLabelable.setAttribute('id', 'box');
	const lblBox = createHtmlElementForTag(doc, 'label');
	lblBox.setAttribute('for', 'box');
	body.appendChild(nonLabelable);
	body.appendChild(lblBox);
	assert.equal(lblBox.control, null);

	// 5. input type=hidden is not labelable
	const hidden = createHtmlElementForTag(doc, 'input');
	hidden.setAttribute('id', 'tok');
	hidden.setAttribute('type', 'hidden');
	const lblHidden = createHtmlElementForTag(doc, 'label');
	lblHidden.setAttribute('for', 'tok');
	body.appendChild(hidden);
	body.appendChild(lblHidden);
	assert.equal(lblHidden.control, null);
	assert.deepEqual(hidden.labels, []);

	// 6. Empty for= does not fall back to descendant
	const lblEmptyFor = createHtmlElementForTag(doc, 'label');
	lblEmptyFor.setAttribute('for', '');
	const btn = createHtmlElementForTag(doc, 'button');
	lblEmptyFor.appendChild(btn);
	body.appendChild(lblEmptyFor);
	assert.equal(lblEmptyFor.control, null);
	assert.deepEqual(btn.labels, []);

	// 7. textarea and progress are labelable
	const ta = createHtmlElementForTag(doc, 'textarea');
	ta.setAttribute('id', 'bio');
	const lblTa = createHtmlElementForTag(doc, 'label');
	lblTa.setAttribute('for', 'bio');
	body.appendChild(ta);
	body.appendChild(lblTa);
	assert.equal(lblTa.control, ta);
	assert.deepEqual(ta.labels, [lblTa]);

	const prog = createHtmlElementForTag(doc, 'progress');
	prog.setAttribute('id', 'p1');
	const lblProg = createHtmlElementForTag(doc, 'label');
	lblProg.setAttribute('for', 'p1');
	body.appendChild(prog);
	body.appendChild(lblProg);
	assert.equal(lblProg.control, prog);
	assert.deepEqual(prog.labels, [lblProg]);

	// 8. Wrapped control ignores non-labelable first child (hidden input)
	const lblSkipHidden = createHtmlElementForTag(doc, 'label');
	const hid2 = createHtmlElementForTag(doc, 'input');
	hid2.setAttribute('type', 'hidden');
	const realInp = createHtmlElementForTag(doc, 'input');
	lblSkipHidden.appendChild(hid2);
	lblSkipHidden.appendChild(realInp);
	body.appendChild(lblSkipHidden);
	assert.equal(lblSkipHidden.control, realInp);
	assert.deepEqual(realInp.labels, [lblSkipHidden]);

	// Verify WorkerDomBridge wasn't needed/broken check on source
	assert.ok(
		fs
			.readFileSync(path.join(ROOT, 'src/vdom/mdnHtmlElements.ts'), 'utf8')
			.includes('export class VirtualHTMLLabelElement'),
	);
});
