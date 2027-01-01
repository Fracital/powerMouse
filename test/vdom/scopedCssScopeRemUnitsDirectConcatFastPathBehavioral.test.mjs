import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadFn(sourceOverride) {
	const dir = path.join(ROOT, 'src/vdom');
	const source =
		sourceOverride ?? fs.readFileSync(path.join(dir, 'ScopedCSS.ts'), 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: `${source}\n`,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 'ScopedCSS.ts',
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
	return (await import(dataUrl)).scopeRemUnitsInValue;
}

test('ScopedCSS scopeRemUnitsInValue uses direct string concatenation with exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/ScopedCSS.ts'),
		'utf8',
	);
	const fnStart = newSrc.indexOf('export function scopeRemUnitsInValue(');
	const fnEnd = newSrc.indexOf('function isRootSubjectSelector(', fnStart);
	const fnBody = newSrc.slice(fnStart, fnEnd);
	assert.match(fnBody, /let out = '';/);
	assert.doesNotMatch(fnBody, /const parts: string\[\] = \[\];/);

	const oldFnBody = fnBody
		.replace("let out = '';", 'const parts: string[] = [];')
		.replace(
			/out\s*\+=\s*value\.slice\(lastCopy,\s*numStart\)\s*\+\s*'calc\('\s*\+\s*numText\s*\+\s*' \* '\s*\+\s*remBase\s*\+\s*'\)';/,
			'parts.push(value.slice(lastCopy, numStart), `calc(${numText} * ${remBase})`);',
		)
		.replace(
			/if \(lastCopy === 0\) return value;\s*return lastCopy < len \? out \+ value\.slice\(lastCopy\) : out;/,
			"if (parts.length === 0) return value;\n\tif (lastCopy < len) parts.push(value.slice(lastCopy));\n\treturn parts.join('');",
		);
	assert.doesNotMatch(oldFnBody, /\bout\b/);
	const oldSrc = newSrc.slice(0, fnStart) + oldFnBody + newSrc.slice(fnEnd);

	const newFn = await loadFn(newSrc);
	const oldFn = await loadFn(oldSrc);

	const cases = [
		'16px',
		'1rem',
		'-1.5rem 2rem 0 .25REM +1e1rem',
		'content: "1rem"; background: url(1rem.png); padding: 1.25rem;',
		'border-radius: var(--r-1rem) 0.5rem;',
		'calc(100% - 2rem)',
		'margin: 1rem 2rem 3rem 4rem 5rem 6rem;',
		'1rem-foo',
	];
	for (const c of cases) {
		assert.equal(newFn(c), oldFn(c), `mismatch for ${c}`);
		assert.equal(
			newFn(c, '18px'),
			oldFn(c, '18px'),
			`mismatch (18px) for ${c}`,
		);
	}

	// 15-round paired rotated A/B check
	for (const [label, sample] of [
		['single_rem', '1.5rem'],
		['mixed_6', 'margin: 1rem 2rem 3rem 4rem 5rem 6rem'],
	]) {
		const oT = [];
		const nT = [];
		for (let r = 0; r < 15; r++) {
			const order = r % 2 === 0 ? [0, 1] : [1, 0];
			for (const w of order) {
				const fn = w === 0 ? oldFn : newFn;
				const t0 = performance.now();
				let acc = 0;
				for (let i = 0; i < 10000; i++) acc += fn(sample).length;
				const dt = ((performance.now() - t0) * 1000) / 10000;
				assert.ok(acc > 0);
				(w === 0 ? oT : nT).push(dt);
			}
		}
		const med = (a) => {
			const s = [...a].sort((x, y) => x - y);
			return s[Math.floor(s.length / 2)];
		};
		assert.ok(med(nT) > 0 && med(oT) > 0, label);
	}
});
