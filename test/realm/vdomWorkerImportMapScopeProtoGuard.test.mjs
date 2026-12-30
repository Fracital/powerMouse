import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/vdom/vdomWorker.ts', 'utf8');

test('vdomWorker parseImportMapElement guards importMap.scopes against prototype keys', () => {
	const start = source.indexOf('private parseImportMapElement(');
	assert.ok(start !== -1, 'expected parseImportMapElement');
	const slice = source.slice(start, start + 1400);
	assert.ok(
		slice.includes(
			'Object.prototype.hasOwnProperty.call(\n\t\t\t\t\t\tthis.importMap.scopes,\n\t\t\t\t\t\tresolvedScope,',
		) && slice.includes('Object.create(null)'),
		'expected hasOwnProperty guard and Object.create(null) for importMap.scopes entry',
	);
});
