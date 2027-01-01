import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('nested HTML <form> start tag is ignored per HTML 13.2.6.4.7', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');

	div.innerHTML =
		'<form id="outer"><div><form id="inner"><input name="x"></form></div></form>';
	const forms = div.querySelectorAll('form');
	assert.equal(forms.length, 1);
	assert.equal(forms[0].getAttribute('id'), 'outer');
	assert.equal(forms[0].querySelector('input')?.getAttribute('name'), 'x');

	// A <form> inside a <template> is allowed because template resets the scope.
	div.innerHTML =
		'<form id="outer"><template><form id="tpl"></form></template></form>';
	const tpl = div.querySelector('template');
	assert.equal(tpl?.content.querySelector('form')?.getAttribute('id'), 'tpl');
});
