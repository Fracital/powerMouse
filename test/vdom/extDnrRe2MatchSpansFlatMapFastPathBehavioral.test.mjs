import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadMatchSpans(sourceOverride) {
	const dir = path.join(ROOT, 'src/extensions/dnr');
	const source =
		sourceOverride ?? fs.readFileSync(path.join(dir, 're2.ts'), 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: `${source}\n`,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 're2.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(dataUrl)).matchSpans;
}

test('dnr re2 matchSpans flattens RegExp indices without flatMap and preserves unmatched groups as -1,-1', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/extensions/dnr/re2.ts'),
		'utf8',
	);
	assert.doesNotMatch(newSrc, /\.indices!\.flatMap/);
	assert.match(newSrc, /const out = new Array<number>\(n \* 2\);/);

	const oldSrc = newSrc.replace(
		/const indices = m\.indices!;[\s\S]*?return out;/,
		'return m.indices!.flatMap((r) => r ?? [-1, -1]);',
	);

	const newFn = await loadMatchSpans(newSrc);
	const oldFn = await loadMatchSpans(oldSrc);

	const cases = [
		[
			'https://a.example/foo/123',
			/^(https):\/\/([^/]+)\/(foo)(?:\/(bar))?\/(\d+)$/d,
		],
		[
			'https://a.example/foo/bar/99',
			/^(https):\/\/([^/]+)\/(foo)(?:\/(bar))?\/(\d+)$/d,
		],
		['no-match-here', /^(foo)(bar)$/d],
		['ab', /(a)?(b)(c)?/d],
		['x=1&y=2', /x=(\d+)/g],
	];
	for (const [input, re] of cases) {
		assert.deepEqual(newFn(input, re), oldFn(input, re), `${input} ${re}`);
	}

	assert.deepEqual(newFn('ab', /(a)?(b)(c)?/d), [0, 2, 0, 1, 1, 2, -1, -1]);
	assert.deepEqual(newFn('b', /(a)?(b)(c)?/d), [0, 1, -1, -1, 0, 1, -1, -1]);
	assert.equal(newFn('nope', /(a)(b)/d), null);

	// 15-round paired rotated A/B check
	const re = /^(https):\/\/([^/]+)\/(foo)(?:\/(bar))?\/(\d+)$/d;
	const input = 'https://a.example/foo/123';
	const oT = [];
	const nT = [];
	for (let r = 0; r < 15; r++) {
		const order = r % 2 === 0 ? [0, 1] : [1, 0];
		for (const w of order) {
			const fn = w === 0 ? oldFn : newFn;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < 10000; i++) acc += fn(input, re)[0];
			const dt = ((performance.now() - t0) * 1000) / 10000;
			assert.ok(acc >= 0);
			(w === 0 ? oT : nT).push(dt);
		}
	}
	const med = (a) => {
		const s = [...a].sort((x, y) => x - y);
		return s[Math.floor(s.length / 2)];
	};
	assert.ok(med(nT) > 0 && med(oT) > 0);
});
