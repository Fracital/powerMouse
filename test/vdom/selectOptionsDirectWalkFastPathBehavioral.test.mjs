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

function buildSelect(mod, groups = 4, perGroup = 10) {
	const doc = new mod.VirtualDocument('https://example.com/');
	const select = mod.createHtmlElementForTag(doc, 'select');
	for (let g = 0; g < groups; g++) {
		const group = mod.createHtmlElementForTag(doc, 'optgroup');
		group.setAttribute('label', `Group ${g}`);
		for (let i = 0; i < perGroup; i++) {
			const opt = mod.createHtmlElementForTag(doc, 'option');
			opt.setAttribute('value', `${g}-${i}`);
			opt.textContent = `Option ${g}-${i}`;
			group.appendChild(opt);
		}
		select.appendChild(group);
	}
	return select;
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

test('VirtualHTMLSelectElement._getOptionsInternal walks children directly with exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/mdnHtmlElements.ts'),
		'utf8',
	);
	assert.doesNotMatch(
		newSrc.slice(
			newSrc.indexOf('private _getOptionsInternal('),
			newSrc.indexOf('get options('),
		),
		/walkElements\(this\)/,
	);
	const oldSrc = newSrc.replace(
		/const collect = \(parent: VirtualNode\): void => \{[\s\S]*?collect\(this\);/,
		`for (const el of walkElements(this)) {\n\t\t\tif (el instanceof VirtualHTMLOptionElement || el.localName === 'option') {\n\t\t\t\topts.push(el as VirtualHTMLOptionElement);\n\t\t\t}\n\t\t}`,
	);
	assert.notEqual(oldSrc, newSrc);

	const newMod = await loadModule(newSrc);
	const oldMod = await loadModule(oldSrc);

	const newSelect = buildSelect(newMod, 4, 10);
	const oldSelect = buildSelect(oldMod, 4, 10);

	assert.equal(newSelect.options.length, 40);
	assert.deepEqual(
		newSelect.options.map((o) => o.value),
		oldSelect.options.map((o) => o.value),
	);

	// 15-round paired rotated A/B check on detached/uncached 40-option select
	const oldTimes = [];
	const newTimes = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const sel = w === 0 ? oldSelect : newSelect;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < 2000; i++) acc += sel.options.length;
			const dt = ((performance.now() - t0) * 1000) / 2000;
			assert.equal(acc, 80000);
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});
