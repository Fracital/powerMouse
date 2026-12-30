import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/server/called.ts', 'utf8');

test('called callHold checks request.signal?.aborted before registering listener', () => {
	assert.ok(
		source.includes(
			'if (request.signal?.aborted) {\n\t\t\t\tresolve(new Response(null, HOLD_RESPONSE_INIT));\n\t\t\t\treturn;\n\t\t\t}',
		),
		'expected early aborted-signal check in callHold()',
	);
});
