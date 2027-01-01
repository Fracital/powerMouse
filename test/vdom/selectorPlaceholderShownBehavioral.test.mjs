import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument } = await loadVdom();

describe(':placeholder-shown selector', () => {
	test('matches empty text-like inputs and textareas with non-empty placeholder', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		body.innerHTML =
			'<input id="i1" placeholder="hint">' +
			'<input id="i2" placeholder="hint" value="hi">' +
			'<input id="i3" placeholder="">' +
			'<input id="i4" type="checkbox" placeholder="chk">' +
			'<input id="i5" type="email" placeholder="a@b">' +
			'<textarea id="t1" placeholder="msg"></textarea>' +
			'<textarea id="t2" placeholder="msg">filled</textarea>' +
			'<div id="d1" placeholder="nope"></div>';

		const ids = Array.from(body.querySelectorAll(':placeholder-shown')).map(
			(el) => el.id,
		);
		assert.deepEqual(ids, ['i1', 'i5', 't1']);

		const i1 = body.querySelector('#i1');
		i1.value = 'typed';
		assert.equal(i1.matches(':placeholder-shown'), false);
		i1.value = '';
		assert.equal(i1.matches(':placeholder-shown'), true);
	});
});
