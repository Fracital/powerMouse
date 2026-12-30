import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const compileSource = fs.readFileSync('src/extensions/dnr/compile.ts', 'utf8');
const engineSource = fs.readFileSync('src/extensions/dnr/engine.ts', 'utf8');
const indexSource = fs.readFileSync('src/extensions/dnr/index.ts', 'utf8');

test('extensions dnr compile, engine, and index push without spread', () => {
	assert.ok(
		!compileSource.includes('warnings.push(...ignored);') &&
			compileSource.includes(
				'for (const warning of ignored) warnings.push(warning);',
			),
		'expected loop push in dnr/compile.ts',
	);
	assert.ok(
		!engineSource.includes('modify.push(...actions);') &&
			engineSource.includes(
				'for (const action of actions) modify.push(action);',
			),
		'expected loop push in dnr/engine.ts',
	);
	assert.ok(
		!indexSource.includes('out.warnings.push(...result.warnings);') &&
			indexSource.includes(
				'for (const warning of result.warnings) out.warnings.push(warning);',
			),
		'expected loop push in dnr/index.ts',
	);
});
