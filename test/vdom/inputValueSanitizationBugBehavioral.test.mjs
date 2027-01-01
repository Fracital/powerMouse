import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const [vdomRes, htmlRes] = await Promise.all([
		esbuild.build({
			entryPoints: ['src/vdom/VirtualDOM.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			write: false,
		}),
		esbuild.build({
			entryPoints: ['src/vdom/mdnHtmlElements.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			write: false,
		}),
	]);
	const [vdom, html] = await Promise.all([
		import(
			`data:text/javascript;base64,${Buffer.from(vdomRes.outputFiles[0].text).toString('base64')}`
		),
		import(
			`data:text/javascript;base64,${Buffer.from(htmlRes.outputFiles[0].text).toString('base64')}`
		),
	]);
	return { vdom, html };
}

test('input value sanitization handles text, email, color, range, and number per HTML spec', async () => {
	const { vdom, html } = await loadModules();
	const doc = new vdom.VirtualDocument();

	const txt = html.createHtmlElementForTag(doc, 'input');
	txt.setAttribute('type', 'text');
	txt.value = 'a\nb\rc';
	assert.equal(txt.value, 'abc');

	const email = html.createHtmlElementForTag(doc, 'input');
	email.setAttribute('type', 'email');
	email.value = '  a@b.com  ';
	assert.equal(email.value, 'a@b.com');

	const color = html.createHtmlElementForTag(doc, 'input');
	color.setAttribute('type', 'color');
	assert.equal(color.value, '#000000');
	color.value = '#ff00AA';
	assert.equal(color.value, '#ff00aa');
	color.value = 'not-a-color';
	assert.equal(color.value, '#000000');

	const rng = html.createHtmlElementForTag(doc, 'input');
	rng.setAttribute('type', 'range');
	assert.equal(rng.value, '50');
	rng.value = '999';
	assert.equal(rng.value, '100');
	rng.value = '-10';
	assert.equal(rng.value, '0');
	rng.setAttribute('min', '0');
	rng.setAttribute('max', '10');
	const rng2 = html.createHtmlElementForTag(doc, 'input');
	rng2.setAttribute('type', 'range');
	rng2.setAttribute('min', '0');
	rng2.setAttribute('max', '10');
	assert.equal(rng2.value, '5');

	const num = html.createHtmlElementForTag(doc, 'input');
	num.setAttribute('type', 'number');
	num.value = 'abc';
	assert.equal(num.value, '');
	num.value = '42.5';
	assert.equal(num.value, '42.5');
});

test('textarea value normalizes CRLF/CR to LF and setSelectionRange clamps start to end when start > end', async () => {
	const { vdom, html } = await loadModules();
	const doc = new vdom.VirtualDocument();

	const ta = html.createHtmlElementForTag(doc, 'textarea');
	ta.value = 'line1\r\nline2\rline3';
	assert.equal(ta.value, 'line1\nline2\nline3');
	assert.equal(ta.textLength, 17);

	ta.setSelectionRange(10, 5);
	assert.equal(ta.selectionStart, 5);
	assert.equal(ta.selectionEnd, 5);

	const inp = html.createHtmlElementForTag(doc, 'input');
	inp.setAttribute('type', 'text');
	inp.value = 'abcdefghijkl';
	inp.setSelectionRange(10, 5);
	assert.equal(inp.selectionStart, 5);
	assert.equal(inp.selectionEnd, 5);
});
