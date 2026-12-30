import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('demo/commits.js', 'utf8');

test('demo commits SSE keepalive clears interval if write throws', () => {
	assert.ok(
		source.includes(
			"const keepalive = setInterval(() => {\n\t\t\ttry {\n\t\t\t\tres.write(': keepalive\\n\\n');\n\t\t\t} catch {\n\t\t\t\tclose();\n\t\t\t}\n\t\t}, KEEPALIVE);",
		),
		'expected try/catch calling close() inside SSE keepalive interval',
	);
});
