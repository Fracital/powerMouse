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

test('input valueAsNumber setter throws InvalidStateError on unsupported types and accepts number/range', async () => {
	const { vdom, html } = await loadModules();
	const doc = new vdom.VirtualDocument();

	const txt = html.createHtmlElementForTag(doc, 'input');
	txt.setAttribute('type', 'text');
	assert.ok(Number.isNaN(txt.valueAsNumber));
	assert.throws(
		() => {
			txt.valueAsNumber = 5;
		},
		(err) => err && err.name === 'InvalidStateError',
	);

	const num = html.createHtmlElementForTag(doc, 'input');
	num.setAttribute('type', 'number');
	num.valueAsNumber = 42.5;
	assert.equal(num.value, '42.5');
	num.valueAsNumber = Number.POSITIVE_INFINITY;
	assert.equal(num.value, '');

	const rng = html.createHtmlElementForTag(doc, 'input');
	rng.setAttribute('type', 'range');
	rng.valueAsNumber = 75;
	assert.equal(rng.value, '75');
});
