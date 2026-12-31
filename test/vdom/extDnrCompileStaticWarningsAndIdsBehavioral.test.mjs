import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { compileStatic } from './src/extensions/dnr/compile.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();
const CTX = {
	extensionBase: `chrome-extension://${'a'.repeat(32)}/`,
	path: 'rules/sub/block.json',
};

test('compileStatic prefixes warnings with basename, caps parse warnings at 5, and counts unsafe rules', () => {
	const bad = [];
	for (let i = 0; i < 6; i++) bad.push({ id: 100 + i });
	bad.push({ bad: true });
	bad.push({
		id: 1,
		priority: 1,
		action: { type: 'block' },
		condition: { urlFilter: '||a.test^' },
	});
	bad.push({
		id: 2,
		priority: 1,
		action: { type: 'redirect', redirect: { url: 'https://b.test/' } },
		condition: { urlFilter: '||c.test^' },
	});

	const res = mod.compileStatic(bad, CTX);
	assert.equal(res.error, undefined);
	assert.equal(res.ruleset.ruleCount, 2);
	assert.equal(res.ruleset.unsafeCount, 1);
	assert.equal(res.warnings.length, 6);
	assert.ok(res.warnings[0].startsWith('block.json: '));
	assert.ok(res.warnings[0].includes('id 100'));
	assert.ok(res.warnings[5].startsWith('block.json: '));
	assert.ok(res.warnings[5].includes('5'));
});

test('compileStatic rejects non-array JSON and duplicate rule IDs', () => {
	const nonArray = mod.compileStatic({ not: 'array' }, CTX);
	assert.equal(nonArray.ruleset, null);
	assert.ok(nonArray.error?.startsWith('block.json: '));

	const dup = mod.compileStatic(
		[
			{
				id: 7,
				priority: 1,
				action: { type: 'block' },
				condition: { urlFilter: '||x.test^' },
			},
			{
				id: 7,
				priority: 2,
				action: { type: 'allow' },
				condition: { urlFilter: '||y.test^' },
			},
		],
		CTX,
	);
	assert.equal(dup.ruleset, null);
	assert.ok(dup.error?.startsWith('block.json: '));
	assert.ok(dup.error?.includes('7'));
});
