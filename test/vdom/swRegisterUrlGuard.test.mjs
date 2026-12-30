import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('WorkerGraphicsMediaApis ServiceWorker.register coerces scriptURL once and guards scope URL', () => {
	const src = readFileSync(
		new URL('../../src/vdom/WorkerGraphicsMediaApis.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/const scriptUrlText = String\(scriptURL\);\s*let resolvedScript: URL;\s*try \{\s*resolvedScript = new URL\(scriptUrlText, baseUrl\);/,
	);
	assert.match(
		src,
		/if \(options\?\.scope\) \{\s*const scopeText = String\(options\.scope\);\s*try \{\s*scopeUrl = new URL\(scopeText, baseUrl\);\s*\} catch \{\s*throw new TypeError\(/,
	);
});
