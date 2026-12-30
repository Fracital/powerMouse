import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

test('WorkerPlatformApis dispose isolates throwing activeAudioContexts close()', () => {
	const src = readFileSync(resolve('src/vdom/WorkerPlatformApis.ts'), 'utf8');
	assert.match(
		src,
		/for \(const ctx of Array\.from\(activeAudioContexts\)\) \{\s*try \{\s*const result = ctx\.close\(\);\s*if \(result && typeof result\.catch === 'function'\) \{\s*result\.catch\(\(\) => \{\}\);\s*\}\s*\} catch \{/,
	);
});
