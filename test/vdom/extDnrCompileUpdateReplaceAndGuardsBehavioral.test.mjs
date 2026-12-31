import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { compileUpdate } from './src/extensions/dnr/compile.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { compileUpdate } = mod;

const LIMITS = {
	rules: 3,
	unsafe: 3,
	regex: 2,
	messages: {
		rules: 'rules limit exceeded',
		unsafe: 'unsafe limit exceeded',
		regex: 'regex limit exceeded',
	},
};

const CTX = {
	extensionOrigin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
};

function blockRule(id, urlFilter) {
	return {
		id,
		action: { type: 'block' },
		condition: { urlFilter },
	};
}

describe('src/extensions/dnr/compile.ts compileUpdate behavioral', () => {
	test('adds rules, replaces via removeRuleIds, and ignores nonexistent removeRuleIds', () => {
		const r1 = blockRule(1, '||one.example');
		const r2 = blockRule(2, '||two.example');
		const added = compileUpdate([], undefined, [r1, r2], LIMITS, CTX);
		assert.equal(added.error, undefined);
		assert.equal(added.source.length, 2);

		const r1Updated = blockRule(1, '||one-updated.example');
		const replaced = compileUpdate(
			added.source,
			[1, 999],
			[r1Updated],
			LIMITS,
			CTX,
		);
		assert.equal(replaced.error, undefined);
		assert.deepEqual(
			replaced.source.map((r) => [r.id, r.condition.urlFilter]),
			[
				[2, '||two.example'],
				[1, '||one-updated.example'],
			],
		);
	});

	test('rejects duplicate existing IDs and enforces limits.rules', () => {
		const r1 = blockRule(1, '||one.example');
		const dup = compileUpdate(
			[r1],
			[],
			[blockRule(1, '||dup.example')],
			LIMITS,
			CTX,
		);
		assert.ok(dup.error && /unique ID/i.test(dup.error));

		const tooMany = compileUpdate(
			[blockRule(1, '||a.example'), blockRule(2, '||b.example')],
			[],
			[blockRule(3, '||c.example'), blockRule(4, '||d.example')],
			LIMITS,
			CTX,
		);
		assert.equal(tooMany.error, LIMITS.messages.rules);
	});
});
