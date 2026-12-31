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
					collectFormEntries,
					isFormControlDisabled,
					serializeFormSubmission,
					VirtualFileList,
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

test('collectFormEntries and serializeFormSubmission respect disabled, checkbox defaults, submitters, and image coordinates', async () => {
	const {
		VirtualDocument,
		createHtmlElementForTag,
		collectFormEntries,
		isFormControlDisabled,
		serializeFormSubmission,
	} = await loadModules();
	const doc = new VirtualDocument();
	const form = createHtmlElementForTag(doc, 'form', 1100);
	const text = createHtmlElementForTag(doc, 'input', 1101);
	text.name = 'q';
	text.value = 'hello world';
	const disabled = createHtmlElementForTag(doc, 'input', 1102);
	disabled.name = 'skip';
	disabled.value = 'no';
	disabled.disabled = true;
	const cb = createHtmlElementForTag(doc, 'input', 1103);
	cb.type = 'checkbox';
	cb.name = 'agree';
	cb.checked = true;
	const submit = createHtmlElementForTag(doc, 'input', 1104);
	submit.type = 'submit';
	submit.name = 'go';
	submit.value = 'Send';
	const img = createHtmlElementForTag(doc, 'input', 1105);
	img.type = 'image';
	img.name = 'pic';
	form.append(text, disabled, cb, submit, img);

	assert.equal(isFormControlDisabled(disabled), true);
	assert.equal(isFormControlDisabled(text), false);

	assert.deepEqual(collectFormEntries(form, submit), [
		['q', 'hello world'],
		['agree', 'on'],
		['go', 'Send'],
	]);
	assert.deepEqual(collectFormEntries(form, img), [
		['q', 'hello world'],
		['agree', 'on'],
		['pic.x', '0'],
		['pic.y', '0'],
	]);

	const serialized = serializeFormSubmission(
		form,
		submit,
		'https://example.com/search',
	);
	assert.ok(serialized);
	assert.equal(serialized.method, 'get');
	assert.ok(serialized.finalUrl.includes('q=hello'));
});

test('VirtualFileList exposes length, item(), index access, and iteration', async () => {
	const { VirtualFileList } = await loadModules();
	const files = [{ name: 'a.txt' }, { name: 'b.png' }];
	const list = new VirtualFileList(files);

	assert.equal(list.length, 2);
	assert.equal(list.item(0), files[0]);
	assert.equal(list.item(1), files[1]);
	assert.equal(list.item(5), null);
	assert.equal(list.item(NaN), null);
	assert.deepEqual([...list], files);
});
