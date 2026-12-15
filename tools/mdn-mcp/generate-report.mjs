#!/usr/bin/env node
/**
 * Runs the MDN Web API sweep against src/{realm,vdom,devtools}/ and writes the
 * aggregated coverage and gap report to docs/mdn-api-sweep.md.
 */
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditStompAgainstMdn, buildSweepPlan } from './audit.mjs';
import { loadCatalog } from './catalog.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');
const REPORT_PATH = resolve(REPO_ROOT, 'docs', 'mdn-api-sweep.md');

function renderMarkdown(audit, plan) {
	const lines = [];
	const t = audit.totals;

	lines.push('# MDN Web API coverage sweep (Stomp)');
	lines.push('');
	lines.push(`Generated: ${audit.catalogGeneratedAt}`);
	lines.push(
		`Catalog: \`@mdn/browser-compat-data\` v${audit.bcdVersion} (${t.catalogInterfaces} interfaces, ${t.catalogMembers} members)`,
	);
	lines.push(
		`Scanned directories: ${audit.scanned.directories.map((d) => `\`${d}\``).join(', ')} (${audit.scanned.filesCount} source files)`,
	);
	lines.push(`Baseline scope: ${audit.scope}`);
	lines.push('');

	lines.push('## Summary');
	lines.push('');
	lines.push('| Metric | Value |');
	lines.push('| --- | --- |');
	lines.push(
		`| Total MDN BCD catalog | ${t.catalogInterfaces} interfaces / ${t.catalogMembers} members |`,
	);
	lines.push(
		`| Scoped baseline standard Web APIs | ${t.scopedInterfaces} interfaces / ${t.scopedMembers} members |`,
	);
	lines.push(
		`| Implemented interfaces (full + partial) | ${t.implementedInterfaces} / ${t.scopedInterfaces} (${t.interfaceCoveragePct}%) |`,
	);
	lines.push(`| Full baseline interfaces | ${t.fullInterfaces} |`);
	lines.push(`| Partial baseline interfaces | ${t.partialInterfaces} |`);
	lines.push(`| Missing baseline interfaces | ${t.missingInterfaces} |`);
	lines.push(
		`| Implemented baseline members | ${t.implementedMembers} / ${t.scopedMembers} (${t.memberCoveragePct}%) |`,
	);
	lines.push(
		`| Realm globals installed (\`src/realm/StompRealm.ts\`) | ${audit.scanned.realmGlobals.length} (${audit.scanned.realmGlobals.map((g) => `\`${g}\``).join(', ')}) |`,
	);
	lines.push(
		`| CDP DevTools domains (\`src/devtools/\`) | ${audit.scanned.cdpDomains.length} (${audit.scanned.cdpDomains.map((d) => `\`${d}\``).join(', ')}) |`,
	);
	lines.push('');

	lines.push('## Coverage by priority tier');
	lines.push('');
	lines.push(
		'| Tier | Categories | Interfaces | Interface % | Members | Member % |',
	);
	lines.push('| --- | --- | --- | --- | --- | --- |');
	for (const prio of ['P0', 'P1', 'P2']) {
		const s = plan.summaryByPriority[prio];
		lines.push(
			`| ${prio} | ${s.categories.join(', ')} | ${s.implementedInterfaces} / ${s.totalBaselineInterfaces} | ${s.interfaceCoveragePct}% | ${s.implementedMembers} / ${s.totalBaselineMembers} | ${s.memberCoveragePct}% |`,
		);
	}
	lines.push('');

	lines.push('## Coverage by MDN category');
	lines.push('');
	lines.push(
		'| Category | Interfaces | Interface % | Members | Member % | Top missing baseline interfaces |',
	);
	lines.push('| --- | --- | --- | --- | --- | --- |');
	for (const cat of audit.categories) {
		const topMissing = cat.topMissingInterfaces
			.slice(0, 5)
			.map((m) => `\`${m.interface}\` (${m.baselineMembers})`)
			.join(', ');
		lines.push(
			`| ${cat.category} | ${cat.implementedInterfaces} / ${cat.totalInterfaces} | ${cat.interfaceCoveragePct}% | ${cat.implementedMembers} / ${cat.totalMembers} | ${cat.memberCoveragePct}% | ${topMissing || 'none'} |`,
		);
	}
	lines.push('');

	lines.push('## Implemented interfaces and member gaps');
	lines.push('');
	lines.push(
		'| Interface | Category | Coverage | Source files | Sample missing baseline members |',
	);
	lines.push('| --- | --- | --- | --- | --- |');
	for (const impl of audit.implementedInterfaces) {
		const files = impl.files.map((f) => `\`${f}\``).join(', ');
		const sampleMissing =
			impl.missingMembers.length > 0
				? impl.missingMembers
						.slice(0, 8)
						.map((m) => `\`${m}\``)
						.join(', ') +
					(impl.missingMembers.length > 8
						? ` (+${impl.missingMembers.length - 8} more)`
						: '')
				: 'none';
		lines.push(
			`| \`${impl.interface}\` | ${impl.category} | ${impl.implementedMembers}/${impl.totalBaselineMembers} (${impl.memberCoveragePct}%) | ${files} | ${sampleMissing} |`,
		);
	}
	lines.push('');

	lines.push('## Prioritized implementation batches');
	lines.push('');
	for (const prio of ['P0', 'P1', 'P2']) {
		const prioBatches = plan.batches.filter((b) => b.priority === prio);
		lines.push(`### ${prio} batches`);
		lines.push('');
		for (const batch of prioBatches) {
			lines.push(`#### ${batch.id}: ${batch.title}`);
			lines.push('');
			lines.push(`- Categories: ${batch.categories.join(', ')}`);
			lines.push(
				`- Target files: ${batch.targetFiles.map((f) => `\`${f}\``).join(', ')}`,
			);
			lines.push(
				`- Focus gap: ${batch.focusStats.missingFocusInterfaces} missing interfaces, ${batch.focusStats.partialFocusInterfaces} partial interfaces, ${batch.focusStats.missingMembersAcrossFocus} missing baseline members`,
			);
			if (batch.partialInterfacesToComplete.length > 0) {
				const parts = batch.partialInterfacesToComplete.map(
					(p) =>
						`\`${p.interface}\` (${p.implementedMembers}/${p.totalBaselineMembers}, ${p.memberCoveragePct}%)`,
				);
				lines.push(`- Partial interfaces to complete: ${parts.join(', ')}`);
			}
			if (batch.missingInterfacesToImplement.length > 0) {
				const miss = batch.missingInterfacesToImplement.map(
					(m) => `\`${m.interface}\` (${m.baselineMembers})`,
				);
				lines.push(`- Missing interfaces to implement: ${miss.join(', ')}`);
			}
			lines.push(`- Done criteria: ${batch.acceptanceCriteria}`);
			lines.push('');
		}
	}

	lines.push('## Reproducing this sweep via MCP');
	lines.push('');
	lines.push('Run the stdio MCP server or regenerate the catalog and report:');
	lines.push('');
	lines.push('```sh');
	lines.push('node tools/mdn-mcp/update-catalog.mjs');
	lines.push('node tools/mdn-mcp/generate-report.mjs');
	lines.push('node tools/mdn-mcp/server.mjs');
	lines.push('node --test tools/mdn-mcp/mdnMcp.test.mjs');
	lines.push('```');
	lines.push('');
	lines.push(
		'Available MCP tools: `mdn_search`, `mdn_get_interface`, `mdn_audit_stomp`, `mdn_sweep_plan`.',
	);
	lines.push('');

	return lines.join('\n');
}

const catalog = loadCatalog();
const audit = auditStompAgainstMdn(catalog);
const plan = buildSweepPlan(catalog);
const markdown = renderMarkdown(audit, plan);
writeFileSync(REPORT_PATH, markdown, 'utf8');
console.log(`Wrote ${REPORT_PATH} (${markdown.length} bytes)`);
