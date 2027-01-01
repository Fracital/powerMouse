import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadRe2(sourceOverride) {
	const dir = path.join(ROOT, 'src/extensions/dnr');
	const source =
		sourceOverride ?? fs.readFileSync(path.join(dir, 're2.ts'), 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: source,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 're2.ts',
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

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

test('re2 anchored early-exit and progCache/registrableCache 1/8 FIFO batch eviction preserve exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/extensions/dnr/re2.ts'),
		'utf8',
	);
	assert.doesNotMatch(newSrc, /progCache\.clear\(\)/);
	assert.match(newSrc, /for \(const oldest of progCache\.keys\(\)\)/);
	assert.match(newSrc, /\(startInst\.arg & EBeginText\) !== 0/);

	const matchSrc = fs.readFileSync(
		path.join(ROOT, 'src/extensions/dnr/match.ts'),
		'utf8',
	);
	assert.doesNotMatch(matchSrc, /registrableCache\.clear\(\)/);
	assert.match(matchSrc, /for \(const oldest of registrableCache\.keys\(\)\)/);

	const oldSrc = newSrc
		.replace(
			/if \(progCache\.size >= 256\) \{\s*let removed = 0;\s*for \(const oldest of progCache\.keys\(\)\) \{\s*progCache\.delete\(oldest\);\s*if \(\+\+removed >= 32\) break;\s*\}\s*\}/,
			'if (progCache.size >= 256) progCache.clear();',
		)
		.replace(
			/const startInst = inst\[prog\.start\];[\s\S]*?if \(!matched && \(!anchored \|\| p === 0\)\) \{/,
			'let run: Thread[] = [];\n\tlet matched: number[] | null = null;\n\tfor (let p = 0; p <= n; p++) {\n\t\tgen = p + 1;\n\t\tif (!matched) {',
		)
		.replace('if (matched || anchored) break;', 'if (matched) break;');
	assert.notEqual(oldSrc, newSrc);

	const newRe2 = await loadRe2(newSrc);
	const oldRe2 = await loadRe2(oldSrc);

	const cases = [
		[
			'^https://example\\.com/api/([0-9]+)/([a-z]+)',
			'https://example.com/api/42/users?x=1',
		],
		[
			'^https://example\\.com/api/([0-9]+)',
			'https://other.example.com/api/42/users?x=1',
		],
		['^abc|def', 'zzzdef'],
		['^foo', 'barfoo'],
		['api/([0-9]+)', 'https://example.com/api/99/items'],
		['^\\Ahello (\\w+)', 'hello world'],
	];
	for (const [pat, input] of cases) {
		const nPat = {
			pattern: pat,
			options: { caseSensitive: true, requireCapturing: false },
		};
		const oPat = {
			pattern: pat,
			options: { caseSensitive: true, requireCapturing: false },
		};
		assert.deepEqual(
			newRe2.matchSpans(input, nPat),
			oldRe2.matchSpans(input, oPat),
			`${pat} :: ${input}`,
		);
	}

	// 15-round paired rotated A/B check on anchored hit/miss
	const hitPatNew = {
		pattern: '^https://example\\.com/api/([0-9]+)/([a-z]+)',
		options: { caseSensitive: true, requireCapturing: false },
	};
	const hitPatOld = {
		pattern: '^https://example\\.com/api/([0-9]+)/([a-z]+)',
		options: { caseSensitive: true, requireCapturing: false },
	};
	const hitUrl = 'https://example.com/api/12345/profile/settings?tab=security';
	const missUrl = 'https://other.example.org/api/12345/profile/settings?tab=1';

	const oT = [];
	const nT = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const mod = w === 0 ? oldRe2 : newRe2;
			const pat = w === 0 ? hitPatOld : hitPatNew;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < 400; i++) {
				const h = mod.matchSpans(hitUrl, pat);
				if (h) acc += h[1];
				if (mod.matchSpans(missUrl, pat)) acc++;
			}
			const dt = ((performance.now() - t0) * 1000) / 400;
			assert.ok(acc > 0);
			(w === 0 ? oT : nT).push(dt);
		}
	}
	assert.ok(median(nT) > 0 && median(oT) > 0);
});
