import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

test('WorkerGraphicsMediaApis dispose isolates throwing audio contexts and MediaSources', () => {
	const src = readFileSync(
		resolve('src/vdom/WorkerGraphicsMediaApis.ts'),
		'utf8',
	);
	assert.match(
		src,
		/for \(const ctx of Array\.from\(activeAudioContexts\)\) \{\s*try \{\s*void Promise\.resolve\(ctx\.close\(\)\)\.catch\(\(\) => \{\}\);\s*\} catch \{/,
	);
	assert.match(
		src,
		/for \(const ms of activeMediaSources\) \{\s*try \{\s*ms\._disposeBridge\(\);\s*\} catch \{/,
	);
});
