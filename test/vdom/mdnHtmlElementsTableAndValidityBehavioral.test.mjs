import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM';
				export {
					createHtmlElementForTag,
					VirtualValidityState,
				} from './src/vdom/mdnHtmlElements';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('VirtualHTMLTableElement enforces HierarchyRequestError guards and orders rows head/body/foot', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const table = createHtmlElementForTag(doc, 'table', 300);
	const div = createHtmlElementForTag(doc, 'div', 301);

	assert.throws(
		() => {
			table.caption = div;
		},
		(err) => err.name === 'HierarchyRequestError',
	);
	assert.throws(
		() => {
			table.tHead = div;
		},
		(err) => err.name === 'HierarchyRequestError',
	);
	assert.throws(
		() => {
			table.tFoot = div;
		},
		(err) => err.name === 'HierarchyRequestError',
	);

	const caption = createHtmlElementForTag(doc, 'caption', 302);
	const tfoot = createHtmlElementForTag(doc, 'tfoot', 303);
	const thead = createHtmlElementForTag(doc, 'thead', 304);
	const tbody = createHtmlElementForTag(doc, 'tbody', 305);
	const trHead = createHtmlElementForTag(doc, 'tr', 306);
	const trBody = createHtmlElementForTag(doc, 'tr', 307);
	const trFoot = createHtmlElementForTag(doc, 'tr', 308);
	thead.appendChild(trHead);
	tbody.appendChild(trBody);
	tfoot.appendChild(trFoot);

	table.tFoot = tfoot;
	table.appendChild(tbody);
	table.tHead = thead;
	table.caption = caption;

	assert.equal(table.firstChild, caption);
	assert.equal(table.caption, caption);
	assert.equal(table.tHead, thead);
	assert.equal(table.tFoot, tfoot);
	assert.equal(table.tBodies.length, 1);
	assert.deepEqual(table.rows, [trHead, trBody, trFoot]);
});

test('VirtualValidityState evaluates every flag and valid getter dynamically', async () => {
	const { VirtualValidityState } = await loadModules();
	const flags = {
		badInput: false,
		customError: false,
		patternMismatch: false,
		rangeOverflow: false,
		rangeUnderflow: false,
		stepMismatch: false,
		tooLong: false,
		tooShort: false,
		typeMismatch: false,
		valueMissing: false,
	};
	const state = new VirtualValidityState(() => flags);
	assert.equal(state.valid, true);

	for (const key of Object.keys(flags)) {
		flags[key] = true;
		assert.equal(state[key], true);
		assert.equal(state.valid, false);
		flags[key] = false;
		assert.equal(state[key], false);
		assert.equal(state.valid, true);
	}
});
