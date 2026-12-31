import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { checkSchema } from './src/extensions/dnr/indexRule.ts';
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

test('checkSchema accepts valid rules with unknown keys', () => {
	assert.doesNotThrow(() =>
		mod.checkSchema({
			id: 1,
			priority: 2,
			extraField: 'ignored',
			condition: {
				urlFilter: '||example.com^',
				domainType: 'thirdParty',
				resourceTypes: ['script'],
				requestMethods: ['get'],
				tabIds: [1, 2],
				unknownCondition: true,
			},
			action: {
				type: 'block',
				unknownAction: 123,
			},
		}),
	);
});

test('checkSchema rejects wrong types and unknown enum values with key names', () => {
	assert.throws(() => mod.checkSchema([]), /dictionary|rule/i);
	assert.throws(
		() =>
			mod.checkSchema({ id: 1.5, condition: {}, action: { type: 'block' } }),
		/id/i,
	);
	assert.throws(
		() => mod.checkSchema({ id: 1, action: { type: 'block' } }),
		/condition/i,
	);
	assert.throws(
		() => mod.checkSchema({ id: 1, condition: {}, action: { type: 'drop' } }),
		/action\.type/i,
	);
	assert.throws(
		() =>
			mod.checkSchema({
				id: 1,
				condition: { domainType: 'both' },
				action: { type: 'block' },
			}),
		/domainType/i,
	);
	assert.throws(
		() =>
			mod.checkSchema({
				id: 1,
				condition: { tabIds: ['1'] },
				action: { type: 'block' },
			}),
		/tabIds/i,
	);
	assert.throws(
		() =>
			mod.checkSchema({
				id: 1,
				condition: { resourceTypes: ['bogus'] },
				action: { type: 'block' },
			}),
		/resourceTypes/i,
	);
	assert.throws(
		() =>
			mod.checkSchema({
				id: 1,
				condition: { requestMethods: ['brew'] },
				action: { type: 'block' },
			}),
		/requestMethods/i,
	);
});
