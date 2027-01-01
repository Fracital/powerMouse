import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function extractTemporalDep() {
	const src = readFileSync(`${rootDir}/src/rtc/video.ts`, 'utf8');
	assert.match(src, /const EMPTY_DEPS: number\[\] = \[\];/);
	const start = src.indexOf('\t\tconst limit = Math.min(temporal || 1');
	assert.ok(start > 0, 'limit loop not found');
	const end = src.indexOf('\t\tlast[temporal] = id;', start);
	assert.ok(end > start, 'end of svc block not found');
	const body = src.slice(start, end);
	const js = ts.transpileModule(
		`const EMPTY_DEPS = [];\nfunction step(last, temporal, id, layer) {\n${body}\nreturn svc;\n}`,
		{
			compilerOptions: {
				module: ts.ModuleKind.CommonJS,
				target: ts.ScriptTarget.ES2022,
			},
		},
	).outputText;
	return new Function(`${js}; return step;`)();
}

test('video #chunk temporal dep matches Math.max(last.slice(0, temporal || 1)) and reuses EMPTY_DEPS', () => {
	const step = extractTemporalDep();
	const layer = { temporal: 3 };

	// keyframe: last filled with zeros -> empty deps (same singleton ref)
	const s1 = step([0, 0, 0], 0, 1, layer);
	const s2 = step([0, 0, 0], 2, 2, layer);
	assert.deepEqual(s1.deps, []);
	assert.deepEqual(s2.deps, []);
	assert.equal(s1.deps, s2.deps);

	// L1T3 progression matches Math.max(...last.slice(0, temporal || 1))
	const cases = [
		[[10, 0, 0], 0, 11],
		[[10, 12, 0], 1, 13],
		[[10, 12, 0], 2, 14],
		[[10, 15, 11], 2, 16],
		[[20, 15, 18], 2, 21],
		[[20, 15, 18], 5, 22],
	];
	for (const [last, temporal, id] of cases) {
		const got = step(last, temporal, id, layer);
		const expectedDep = Math.max(...last.slice(0, temporal || 1));
		assert.deepEqual(got.deps, expectedDep ? [expectedDep] : []);
		assert.equal(got.chain, last[0] && id - last[0]);
		assert.equal(got.temporal, temporal);
	}
});
