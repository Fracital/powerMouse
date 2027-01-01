import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadWave3() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualCustomElementRegistry,
					VirtualSelection,
				} from './src/realm/mdnWave3Platform.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualRange } from './src/vdom/mdnDomCore.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('VirtualCustomElementRegistry validates define(), get/getName, and whenDefined()', async () => {
	const { VirtualCustomElementRegistry } = await loadWave3();
	const reg = new VirtualCustomElementRegistry();

	class Widget {}
	class Other {}

	for (const badName of ['', 'div', 'My-Widget']) {
		assert.throws(() => reg.define(badName, Widget), { name: 'SyntaxError' });
		await assert.rejects(() => reg.whenDefined(badName), {
			name: 'SyntaxError',
		});
	}

	assert.throws(() => reg.define('x-bad', 'not-a-fn'), TypeError);

	function NullProto() {}
	NullProto.prototype = null;
	assert.throws(() => reg.define('x-null-proto', NullProto), TypeError);

	assert.throws(() => reg.define('x-ext', Widget, { extends: 'x-base' }), {
		name: 'NotSupportedError',
	});

	const pending = reg.whenDefined('x-widget');
	reg.define('x-widget', Widget);
	assert.equal(await pending, Widget);
	assert.equal(await reg.whenDefined('x-widget'), Widget);
	assert.equal(reg.get('x-widget'), Widget);
	assert.equal(reg.getName(Widget), 'x-widget');
	assert.equal(reg.get('x-missing'), undefined);
	assert.equal(reg.getName(Other), null);

	assert.throws(() => reg.define('x-widget', Other), {
		name: 'NotSupportedError',
	});
	assert.throws(() => reg.define('x-other', Widget), {
		name: 'NotSupportedError',
	});
});

test('VirtualSelection enforces Range errors, state transitions, and clear methods', async () => {
	const { VirtualSelection, VirtualDocument, VirtualRange } = await loadWave3();
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	const p = doc.createElement('p');
	const text = doc.createTextNode('hello world');
	p.appendChild(text);
	body.appendChild(p);

	const sel = new VirtualSelection(doc);
	assert.equal(sel.rangeCount, 0);
	assert.equal(sel.direction, 'none');
	assert.equal(sel.anchorNode, null);
	assert.equal(sel.focusNode, null);
	assert.equal(sel.isCollapsed, true);
	assert.equal(sel.type, 'None');
	assert.throws(() => sel.getRangeAt(0), { name: 'IndexSizeError' });
	assert.throws(() => sel.getRangeAt(-1), { name: 'IndexSizeError' });
	assert.throws(() => sel.addRange({}), TypeError);

	const collapsed = new VirtualRange(doc);
	collapsed.setStart(text, 2);
	collapsed.collapse(true);
	sel.addRange(collapsed);
	assert.equal(sel.rangeCount, 1);
	assert.equal(sel.isCollapsed, true);
	assert.equal(sel.type, 'Caret');
	assert.equal(sel.direction, 'none');
	assert.equal(sel.getRangeAt(0), collapsed);

	const foreign = new VirtualRange(doc);
	assert.throws(() => sel.removeRange(foreign), { name: 'NotFoundError' });
	sel.removeRange(collapsed);
	assert.equal(sel.rangeCount, 0);
	assert.equal(sel.type, 'None');

	const ranged = new VirtualRange(doc);
	ranged.setStart(text, 0);
	ranged.setEnd(text, 5);
	sel.addRange(ranged);
	assert.equal(sel.type, 'Range');
	assert.equal(sel.direction, 'forward');
	assert.equal(sel.anchorNode, text);
	assert.equal(sel.anchorOffset, 0);
	assert.equal(sel.focusNode, text);
	assert.equal(sel.focusOffset, 5);

	sel.empty();
	assert.equal(sel.rangeCount, 0);
	assert.equal(sel.direction, 'none');
});
