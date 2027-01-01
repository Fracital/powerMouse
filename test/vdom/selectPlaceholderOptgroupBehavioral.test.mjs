import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMdnHtml() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnHtmlElements.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('required select treats only first direct empty option as placeholder label', async () => {
	const { createHtmlElementForTag } = await loadMdnHtml();
	const { VirtualDocument } = await (async () => {
		const r = await esbuild.build({
			entryPoints: ['src/vdom/VirtualDOM.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			write: false,
			logLevel: 'silent',
		});
		const c = Buffer.from(r.outputFiles[0].contents).toString('base64');
		return import(`data:text/javascript;base64,${c}`);
	})();
	const doc = new VirtualDocument();
	doc._onElementCreated = null;
	const make = (tag) => createHtmlElementForTag(doc, tag);

	// Direct first empty option is a placeholder label -> valueMissing true.
	const s1 = make('select');
	s1.required = true;
	const p1 = make('option');
	p1.setAttribute('value', '');
	const a1 = make('option');
	a1.setAttribute('value', 'a');
	s1.appendChild(p1);
	s1.appendChild(a1);
	assert.equal(s1.validity.valueMissing, true);
	p1.selected = false;
	a1.selected = true;
	assert.equal(s1.validity.valueMissing, false);

	// Empty option inside optgroup is NOT a placeholder label -> valueMissing false.
	const s2 = make('select');
	s2.required = true;
	const grp = make('optgroup');
	const gEmpty = make('option');
	gEmpty.setAttribute('value', '');
	grp.appendChild(gEmpty);
	s2.appendChild(grp);
	assert.equal(s2.validity.valueMissing, false);

	// Second direct empty option is NOT a placeholder label -> valueMissing false.
	const s3 = make('select');
	s3.required = true;
	const first = make('option');
	first.setAttribute('value', 'x');
	const secondEmpty = make('option');
	secondEmpty.setAttribute('value', '');
	secondEmpty.selected = true;
	s3.appendChild(first);
	s3.appendChild(secondEmpty);
	assert.equal(s3.validity.valueMissing, false);
});
