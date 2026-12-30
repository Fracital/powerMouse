import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('serviceWorker passes null body for 204/205/304 responses when cloning headers', () => {
	const src = fs.readFileSync('src/server/serviceWorker.ts', 'utf8');
	assert.match(
		src,
		/headers\.set\('origin-agent-cluster', '\?1'\);\s*const nullBody =\s*response\.status === 204 \|\|\s*response\.status === 205 \|\|\s*response\.status === 304;\s*return new Response\(nullBody \? null : response\.body,/,
	);
	assert.match(
		src,
		/headers\.set\('cross-origin-resource-policy', 'cross-origin'\);\s*const nullBody =\s*response\.status === 204 \|\|\s*response\.status === 205 \|\|\s*response\.status === 304;\s*return new Response\(nullBody \? null : response\.body,/,
	);
});
