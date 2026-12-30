import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('inject stream controllers guard enqueue/close/error against closed or cancelled streams', () => {
	const bare = fs.readFileSync('src/inject/bareClient.ts', 'utf8');
	assert.match(
		bare,
		/socket\.addEventListener\('message', \(event\) => \{\s*try \{\s*controller\.enqueue\(\(event as MessageEvent\)\.data\);/,
	);
	assert.match(
		bare,
		/socket\.addEventListener\('error', \(\) => \{\s*try \{\s*controller\.error\(/,
	);

	const wt = fs.readFileSync('src/inject/webTransport.ts', 'utf8');
	assert.match(
		wt,
		/try \{\s*session\.controllers\[message\.uni \? 3 : 2\]\?\.enqueue\?\.\(made\);\s*\} catch \{/,
	);
	assert.match(
		wt,
		/try \{\s*if \(message\.b\) controller\.enqueue\(new Uint8Array\(message\.b\)\);/,
	);

	const sw = fs.readFileSync(
		'src/inject/worker/modules/ServiceWorkerGlobal.ts',
		'utf8',
	);
	assert.match(
		sw,
		/try \{\s*if \(chunk\.done\) controller\.close\(\);\s*else controller\.enqueue\(chunk\.value\);\s*\} catch \{/,
	);
});
