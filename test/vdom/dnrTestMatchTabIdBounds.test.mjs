import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('DNR testMatchOutcome rejects non-integer, non-finite, or negative tabId values', () => {
	const src = fs.readFileSync('src/extensions/dnr/engine.ts', 'utf8');
	assert.match(
		src,
		/if \(!Number\.isInteger\(tabId\) \|\| tabId < TAB_ID_NONE\)\s*throw new Error\(LIMIT_MESSAGES\.invalidTestTabId\);/,
	);
});
