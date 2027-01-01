import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadModule(sourceOverride) {
	const dir = path.join(ROOT, 'src/vdom');
	const source =
		sourceOverride ??
		fs.readFileSync(path.join(dir, 'mdnHtmlElements.ts'), 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: `
export { VirtualDocument } from './VirtualDOM.ts';
${source}
`,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 'mdnHtmlElements.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

function buildForm(mod, fields, method = 'post', enctype) {
	const doc = new mod.VirtualDocument('https://example.com/');
	const form = mod.createHtmlElementForTag(doc, 'form');
	form.setAttribute('action', 'https://example.com/submit');
	form.setAttribute('method', method);
	if (enctype) form.setAttribute('enctype', enctype);
	for (const [name, value] of fields) {
		const inp = mod.createHtmlElementForTag(doc, 'input');
		inp.setAttribute('name', name);
		inp.setAttribute('value', value);
		form.appendChild(inp);
	}
	return form;
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

test('serializeFormSubmission direct urlencoded encoding matches URLSearchParams across ASCII, Unicode, and lone surrogates', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/mdnHtmlElements.ts'),
		'utf8',
	);
	assert.doesNotMatch(
		newSrc.slice(
			newSrc.indexOf('export function serializeFormSubmission'),
			newSrc.indexOf('export const SANDBOX_TOKENS'),
		),
		/new URLSearchParams\(\)/,
	);
	const oldSrc = newSrc
		.replace(
			'const qs = encodeFormUrlEncoded(entries);',
			'const params = new URLSearchParams();\n\t\tfor (const [k, v] of entries) params.append(k, v);\n\t\tconst qs = params.toString();',
		)
		.replace(
			'body: encodeFormUrlEncoded(entries),',
			'body: (() => { const params = new URLSearchParams(); for (const [k, v] of entries) params.append(k, v); return params.toString(); })(),',
		);
	assert.notEqual(oldSrc, newSrc);

	const newMod = await loadModule(newSrc);
	const oldMod = await loadModule(oldSrc);

	const fields = [
		['simple', 'abc123*-._'],
		['space', 'hello world  two'],
		['reserved', "!#$%&'()+,-./:;<=>?@[\\]^_`{|}~"],
		['tilde', '~tilde~'],
		['unicode', 'cafe \u00e9 \u4e2d\u6587 \ud83d\ude00'],
		['surrogate', 'a\ud800b\udc00c'],
		['empty', ''],
		['key with spaces & =', 'v=1&2'],
		['k1', 'val1'],
		['k2', 'val2'],
		['k3', 'val3'],
		['k4', 'val4'],
	];

	// Exact parity with native URLSearchParams for both POST and GET
	const ref = new URLSearchParams();
	for (const [k, v] of fields) ref.append(k, v);
	const expected = ref.toString();

	const postNew = newMod.serializeFormSubmission(
		buildForm(newMod, fields, 'post'),
	);
	const postOld = oldMod.serializeFormSubmission(
		buildForm(oldMod, fields, 'post'),
	);
	assert.equal(postNew.body, expected);
	assert.equal(postNew.body, postOld.body);
	assert.equal(postNew.contentType, 'application/x-www-form-urlencoded');

	const getNew = newMod.serializeFormSubmission(
		buildForm(newMod, fields, 'get'),
	);
	const getOld = oldMod.serializeFormSubmission(
		buildForm(oldMod, fields, 'get'),
	);
	assert.equal(getNew.finalUrl, getOld.finalUrl);

	const txtNew = newMod.serializeFormSubmission(
		buildForm(newMod, fields, 'post', 'text/plain'),
	);
	const txtOld = oldMod.serializeFormSubmission(
		buildForm(oldMod, fields, 'post', 'text/plain'),
	);
	assert.equal(txtNew.body, txtOld.body);

	// 15-round paired rotated A/B check on 12-field POST serialization
	const asciiFields = Array.from({ length: 12 }, (_, i) => [
		`field_${i}`,
		`value_${i}_hello`,
	]);
	const formNew = buildForm(newMod, asciiFields, 'post');
	const formOld = buildForm(oldMod, asciiFields, 'post');
	const oldTimes = [];
	const newTimes = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const mod = w === 0 ? oldMod : newMod;
			const form = w === 0 ? formOld : formNew;
			const t0 = performance.now();
			let len = 0;
			for (let i = 0; i < 1000; i++)
				len += mod.serializeFormSubmission(form).body.length;
			const dt = ((performance.now() - t0) * 1000) / 1000;
			assert.ok(len > 0);
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});
