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

test('input type=file rejects non-empty programmatic value with InvalidStateError and accepts empty string', async () => {
	const { vdom, html } = await loadModules();
	const doc = new vdom.VirtualDocument();
	const f = html.createHtmlElementForTag(doc, 'input');
	f.setAttribute('type', 'file');

	assert.throws(
		() => {
			f.value = 'C:\\secret.txt';
		},
		(err) => err && err.name === 'InvalidStateError',
	);
	f.value = '';
	assert.equal(f.value, '');
});
