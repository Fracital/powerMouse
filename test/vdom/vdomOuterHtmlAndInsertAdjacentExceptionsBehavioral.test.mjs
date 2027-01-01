import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadVdom() {
	const result = await esbuild.build({
		entryPoints: [path.join(ROOT, 'src/vdom/VirtualDOM.ts')],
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

test('outerHTML, insertAdjacentHTML, and insertAdjacentElement throw spec exceptions', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);

	// 1. outerHTML setter on documentElement throws NoModificationAllowedError (E3461)
	assert.throws(
		() => {
			html.outerHTML = '<html></html>';
		},
		(err) => err?.name === 'NoModificationAllowedError',
	);

	// 2. insertAdjacentHTML('beforebegin'|'afterend') on detached element throws
	//    NoModificationAllowedError even for empty markup (E3460)
	const detached = doc.createElement('div');
	for (const pos of ['beforebegin', 'afterend', 'BEFOREBEGIN', 'AfterEnd']) {
		assert.throws(
			() => detached.insertAdjacentHTML(pos, '<span>x</span>'),
			(err) => err?.name === 'NoModificationAllowedError',
		);
		assert.throws(
			() => detached.insertAdjacentHTML(pos, ''),
			(err) => err?.name === 'NoModificationAllowedError',
		);
	}
	// On documentElement (parent is Document, nodeType 9)
	assert.throws(
		() => html.insertAdjacentHTML('beforebegin', '<p>x</p>'),
		(err) => err?.name === 'NoModificationAllowedError',
	);
	assert.throws(
		() => html.insertAdjacentHTML('afterend', ''),
		(err) => err?.name === 'NoModificationAllowedError',
	);

	// afterbegin/beforeend on detached element still works
	detached.insertAdjacentHTML('afterbegin', '<b>a</b>');
	detached.insertAdjacentHTML('beforeend', '<i>b</i>');
	detached.insertAdjacentHTML('beforeend', '');
	assert.equal(detached.innerHTML, '<b>a</b><i>b</i>');

	// Invalid position throws SyntaxError
	assert.throws(
		() => body.insertAdjacentHTML('middle', '<p>x</p>'),
		(err) => err?.name === 'SyntaxError',
	);

	// 3. insertAdjacentElement throws TypeError on non-Element argument
	assert.throws(
		() => body.insertAdjacentElement('beforeend', doc.createTextNode('txt')),
		TypeError,
	);
	assert.throws(() => body.insertAdjacentElement('beforeend', null), TypeError);
	const span = doc.createElement('span');
	assert.equal(body.insertAdjacentElement('beforeend', span), span);
	assert.equal(body.lastChild, span);
});
