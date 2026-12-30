import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const apiSource = fs.readFileSync('src/extensions/runtime/api.ts', 'utf8');
const contextSource = fs.readFileSync(
	'src/extensions/runtime/context.ts',
	'utf8',
);

test('extensions runtime api guards NAMED prototype keys, inject/targetOf integers, and alarms bounds', () => {
	assert.ok(
		apiSource.includes(
			'const NAMED: Record<string, string> = Object.assign(\n\tObject.create(null) as Record<string, string>,',
		),
		'expected NAMED color map to use null prototype',
	);
	assert.ok(
		apiSource.includes(
			"if (typeof target?.tabId !== 'number' || !Number.isInteger(target.tabId))",
		),
		'expected integer tabId check in inject()',
	);
	assert.ok(
		apiSource.includes('Number.isInteger(details.frameId)'),
		'expected integer frameId check in targetOf()',
	);
	assert.ok(
		apiSource.includes(
			'Math.min(0x7fffffff, Math.max(0, Number.isFinite(ms) ? ms : 0))',
		) &&
			apiSource.includes(
				'Number.isFinite(periodInMinutes) &&\n\t\t\tperiodInMinutes > 0',
			) &&
			apiSource.includes(
				'const when = Number.isFinite(rawWhen) ? rawWhen : Date.now();',
			),
		'expected finite positive period and clamped timeout delay in alarmsApi()',
	);
});

test('extensions runtime context guards ChromeEvent addRules priority', () => {
	assert.ok(
		contextSource.includes(
			'const rawPriority = Number(rule?.priority ?? 100);',
		) &&
			contextSource.includes(
				'priority: Number.isFinite(rawPriority) ? rawPriority : 100,',
			),
		'expected finite priority guard in ChromeEvent.addRules()',
	);
});
