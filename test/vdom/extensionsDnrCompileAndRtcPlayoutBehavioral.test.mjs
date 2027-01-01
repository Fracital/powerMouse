import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { compileStatic, compileUpdate } = await loadModule(
	'src/extensions/dnr/compile.ts',
);
const { Playout } = await loadModule('src/rtc/playout.ts');

describe('src/extensions/dnr/compile', () => {
	test('compileStatic reports non-array error, duplicate id error, and unparsed rule warning', () => {
		const notArray = compileStatic({}, { path: 'rules/static.json' });
		assert.equal(notArray.ruleset, null);
		assert.match(notArray.error ?? '', /^static\.json:/);

		const dup = compileStatic(
			[
				{
					id: 7,
					action: { type: 'block' },
					condition: { urlFilter: 'ads.example' },
				},
				{
					id: 7,
					action: { type: 'allow' },
					condition: { urlFilter: 'ads.example' },
				},
			],
			{ path: 'rules/static.json' },
		);
		assert.equal(dup.ruleset, null);
		assert.match(dup.error ?? '', /7/);

		const mixed = compileStatic(
			[
				'not-a-rule',
				{
					id: 1,
					action: { type: 'block' },
					condition: { urlFilter: 'ads.example' },
				},
			],
			{ path: 'rules/static.json' },
		);
		assert.ok(mixed.ruleset);
		assert.equal(mixed.ruleset.ruleCount, 1);
		assert.equal(mixed.ruleset.unsafeCount, 0);
		assert.equal(mixed.warnings.length, 1);
		assert.match(mixed.warnings[0], /^static\.json:/);
	});

	test('compileUpdate removes and adds rules cleanly', () => {
		const limits = {
			rules: 10,
			unsafe: 10,
			regex: 10,
			messages: { rules: 'too many', unsafe: 'too unsafe', regex: 'too regex' },
		};
		const current = [
			{
				id: 1,
				action: { type: 'block' },
				condition: { urlFilter: 'a.example' },
			},
			{
				id: 2,
				action: { type: 'allow' },
				condition: { urlFilter: 'b.example' },
			},
		];
		const updated = compileUpdate(
			current,
			[1],
			[
				{
					id: 3,
					action: { type: 'block' },
					condition: { urlFilter: 'c.example' },
				},
			],
			limits,
			{ session: false },
		);
		assert.equal(updated.error, undefined);
		assert.ok(updated.ruleset);
		assert.equal(updated.ruleset.ruleCount, 2);
		assert.deepEqual(
			updated.source?.map((r) => r.id),
			[2, 3],
		);
	});
});

describe('src/rtc/playout Playout', () => {
	test('handles push, decide, take, late discard, expand, stretched, and clear', () => {
		const discarded = [];
		const playout = new Playout({
			rate: 48,
			initialMs: 80,
			maxMs: 120,
			discard: (value) => discarded.push(value),
		});

		assert.equal(playout.decide(0, 0, null, 0), 'expand');
		assert.equal(playout.stats.gaps, 1);

		playout.push(0, 960, 'f0', 0);
		playout.push(960, 960, 'f1', 20);
		assert.equal(playout.held, 2);
		assert.equal(playout.decide(20, 0, 'expand', 0), 'normal');
		assert.equal(playout.take(), 'f0');
		assert.equal(playout.stats.played, 1);

		// Late frame behind #next (960) is discarded.
		playout.push(0, 960, 'late', 30);
		assert.equal(playout.stats.late, 1);
		assert.deepEqual(discarded, ['late']);

		playout.stretched(-5, 30);
		playout.stretched(3, 95);
		assert.equal(playout.stats.removedMs, 5);
		assert.equal(playout.stats.insertedMs, 3);

		playout.reset();
		playout.clear();
		assert.equal(playout.held, 0);
		assert.deepEqual(discarded, ['late', 'f1']);
	});
});
