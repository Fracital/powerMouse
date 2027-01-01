import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadModifiedQuery(sourceOverride) {
	const dir = path.join(ROOT, 'src/extensions/dnr');
	const source =
		sourceOverride ?? fs.readFileSync(path.join(dir, 'actions.ts'), 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: `${source}\n`,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 'actions.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(dataUrl)).modifiedQuery;
}

test('dnr actions modifiedQuery slices unchanged pairs directly with exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/extensions/dnr/actions.ts'),
		'utf8',
	);
	assert.match(
		newSrc,
		/out \+= equals < 0 \? key \+ '=' : query\.slice\(at, end\);/,
	);

	const oldSrc = newSrc.replace(
		/if \(replace < 0\) \{[\s\S]*?return changed \? out : null;/,
		`if (replace < 0) {
			const val = equals < 0 ? '' : query.slice(equals + 1, end);
			const piece = \`\${key}=\${val}\`;
			out = hasOut ? \`\${out}&\${piece}\` : piece;
			hasOut = true;
		} else {
			if (!pendingCopied) {
				pending = pending!.slice();
				pendingCopied = true;
			}
			const piece = \`\${key}=\${pending![replace].value}\`;
			out = hasOut ? \`\${out}&\${piece}\` : piece;
			hasOut = true;
			changed = true;
			pending!.splice(replace, 1);
		}
		at = end + 1;
	}
	if (pending) {
		for (let i = 0; i < pending.length; i++) {
			const pair = pending[i];
			if (!pair.replaceOnly) {
				const piece = \`\${pair.key}=\${pair.value}\`;
				out = hasOut ? \`\${out}&\${piece}\` : piece;
				hasOut = true;
				changed = true;
			}
		}
	}
	return changed ? out : null;`,
	);

	const newFn = await loadModifiedQuery(newSrc);
	const oldFn = await loadModifiedQuery(oldSrc);

	const cases = [
		[
			'a=1&utm_source=x&b=2&flag&c=3',
			{
				removeParams: ['utm_source'],
				addOrReplaceParams: [
					{ key: 'b', value: '20' },
					{ key: 'd', value: '4' },
					{ key: 'only', value: 'nope', replaceOnly: true },
				],
			},
		],
		[
			'a=1&b=2&c=3',
			{
				removeParams: ['z'],
			},
		],
		[
			'flag&k=v=extra&',
			{
				removeParams: ['missing'],
				addOrReplaceParams: [{ key: 'flag', value: 'on' }],
			},
		],
		[
			'',
			{
				addOrReplaceParams: [{ key: 'x', value: '1' }],
			},
		],
		['a=1&b=2', {}],
	];

	for (const [query, transform] of cases) {
		assert.equal(newFn(query, transform), oldFn(query, transform), query);
	}
	assert.equal(newFn(cases[0][0], cases[0][1]), 'a=1&b=20&flag=&c=3&d=4');
	assert.equal(newFn('a=1&b=2&c=3', { removeParams: ['z'] }), null);

	// 15-round paired rotated A/B check
	const benchQ = 'a=1&b=2&c=3&d=4&e=5&f=6&utm_source=ad&g=7&h=8';
	const benchT = {
		removeParams: ['utm_source'],
		addOrReplaceParams: [{ key: 'd', value: '40' }],
	};
	const oT = [];
	const nT = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const fn = w === 0 ? oldFn : newFn;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < 10000; i++) acc += fn(benchQ, benchT).length;
			const dt = ((performance.now() - t0) * 1000) / 10000;
			assert.ok(acc > 0);
			(w === 0 ? oT : nT).push(dt);
		}
	}
	const med = (a) => {
		const s = [...a].sort((x, y) => x - y);
		return s[Math.floor(s.length / 2)];
	};
	assert.ok(med(nT) > 0 && med(oT) > 0);
});
