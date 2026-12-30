import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

test('demo/server.js port parsing uses radix 10 and bounds ports to 1..65535', () => {
	const src = readFileSync(resolve('demo/server.js'), 'utf8');
	assert.match(
		src,
		/const portList = \(text\) =>\s*\(text \?\? ''\)\s*\.split\(','\)\s*\.map\(\(text\) => parseInt\(text, 10\)\)\s*\.filter\(\s*\(number\) => Number\.isFinite\(number\) && number > 0 && number < 65536,\s*\);/,
	);
	assert.match(
		src,
		/let port = parseInt\(process\.env\.PORT \|\| '', 10\);\s*if \(!Number\.isFinite\(port\) \|\| port < 1 \|\| port > 65535\) port = 8080;/,
	);
	assert.match(
		src,
		/\.map\(\(text\) => parseInt\(text, 10\)\)\s*\.filter\(\s*\(number\) => Number\.isFinite\(number\) && number > 0 && number < 65536,\s*\);/,
	);
});
