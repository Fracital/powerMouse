import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('WorkerGraphicsMediaApis dispose guards AudioContext close and MediaSource teardown', () => {
	const src = readFileSync(
		new URL('../../src/vdom/WorkerGraphicsMediaApis.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/for \(const ctx of Array\.from\(activeAudioContexts\)\) \{\s*try \{\s*ctx\.close\(\)\.catch\(\(\) => \{\}\);\s*\} catch \{/,
	);
	assert.match(
		src,
		/for \(const ms of activeMediaSources\) \{\s*try \{\s*ms\._disposeBridge\(\);\s*\} catch \{/,
	);
});
