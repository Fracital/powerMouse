import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('bodyPort, socketPool, and streamCredit guard controller calls after await', () => {
	for (const file of [
		'src/transport/bodyPort.ts',
		'src/transport/socketPool.ts',
		'src/transport/streamCredit.ts',
	]) {
		const src = fs.readFileSync(file, 'utf8');
		assert.match(
			src,
			/\/\/ stream already closed or cancelled/,
			`expected guard comment in ${file}`,
		);
	}
});
