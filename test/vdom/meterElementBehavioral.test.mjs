import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export {
					VirtualHTMLMeterElement,
					createHtmlElementForTag,
				} from './src/vdom/mdnHtmlElements.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('VirtualHTMLMeterElement defaults, clamping, setters, and labels', async () => {
	const { VirtualDocument, VirtualHTMLMeterElement, createHtmlElementForTag } =
		await loadModules();
	const doc = new VirtualDocument();
	let id = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, id++);

	const meter = el('meter');
	assert.ok(meter instanceof VirtualHTMLMeterElement);
	assert.equal(meter.min, 0);
	assert.equal(meter.max, 1);
	assert.equal(meter.value, 0);
	assert.equal(meter.low, 0);
	assert.equal(meter.high, 1);
	assert.equal(meter.optimum, 0.5);

	meter.setAttribute('value', '150');
	assert.equal(meter.value, 1);

	meter.min = 10;
	meter.max = 5;
	assert.equal(meter.min, 10);
	assert.equal(meter.max, 10);
	assert.equal(meter.value, 10);

	meter.max = 100;
	meter.low = 40;
	meter.high = 20;
	assert.equal(meter.low, 40);
	assert.equal(meter.high, 40);

	meter.high = 80;
	meter.optimum = 200;
	assert.equal(meter.high, 80);
	assert.equal(meter.optimum, 100);

	meter.value = 50;
	assert.equal(meter.value, 50);
	meter.value = -5;
	assert.equal(meter.value, 10);

	meter.id = 'disk';
	const root = el('div');
	const label = el('label');
	label.setAttribute('for', 'disk');
	root.appendChild(label);
	root.appendChild(meter);
	doc.appendChild(root);
	assert.deepEqual(meter.labels, [label]);
});
