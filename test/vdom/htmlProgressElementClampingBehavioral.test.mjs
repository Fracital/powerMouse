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

test('VirtualHTMLProgressElement clamps value to [0, max], defaults max to 1, and reports position', async () => {
	const { vdom, html } = await loadModules();
	const doc = new vdom.VirtualDocument();
	const prog = html.createHtmlElementForTag(doc, 'progress');

	assert.equal(prog.max, 1);
	assert.equal(prog.value, 0);
	assert.equal(prog.position, -1);

	prog.setAttribute('max', '100');
	assert.equal(prog.max, 100);

	prog.value = 150;
	assert.equal(prog.value, 100);
	assert.equal(prog.position, 1);

	prog.value = -5;
	assert.equal(prog.value, 0);
	assert.equal(prog.position, 0);

	prog.value = 25;
	assert.equal(prog.value, 25);
	assert.equal(prog.position, 0.25);

	prog.setAttribute('max', '-10');
	assert.equal(prog.max, 1);
	assert.equal(prog.value, 1);
});
