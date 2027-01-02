// Matched rules, as Chrome's ActionTracker keeps them
// (extensions/browser/api/declarative_net_request/action_tracker.cc): per
// extension and tab, recorded only for an extension with
// declarativeNetRequestFeedback (or activeTab and a tab), a main frame
// navigation's matches held until it commits, the rules of a tab that is
// no longer the document's moved to the unknown tab and dropped five
// minutes on; getMatchedRules filters by tab and time, the action count
// leaves allow rules out, onRuleMatchedDebug reports every match.

import {
	NON_ACTIVE_TAB_RULE_LIFESPAN_MS,
	TAB_ID_NONE,
	type DnrAction,
	type DnrRequest,
} from './types';

/** MatchedRule */
export interface MatchedRule {
	ruleId: number;
	rulesetId: string;
}

/** MatchedRuleInfo, as getMatchedRules answers it */
export interface MatchedRuleInfo {
	rule: MatchedRule;
	timeStamp: number;
	tabId: number;
}

export interface RequestDetails {
	requestId: string;
	url: string;
	initiator?: string;
	method: string;
	frameId: number;
	documentId?: string;
	parentFrameId: number;
	tabId: number;
	type: string;
}

export interface MatchedRuleInfoDebug {
	rule: { ruleId: number; rulesetId: string };
	request: RequestDetails;
}

interface Tracked {
	rules: MatchedRuleInfo[];
	actionCount: number;
}

export interface TrackerHooks {
	now?: () => number;
	/** whether the extension may read its matches (feedback, or activeTab for a tab) */
	canRecord: (extensionId: string, tabId: number) => boolean;
	/** onRuleMatchedDebug, for an extension listening */
	debug?: (extensionId: string, info: MatchedRuleInfoDebug) => void;
	/** IsValidTabId: a request of a tab that is gone counts as the unknown tab's */
	validTab?: (tabId: number) => boolean;
	/** the badge: setExtensionActionOptions({displayActionCountAsBadgeText}) */
	badge?: (extensionId: string, tabId: number, count: number) => void;
	useBadge?: (extensionId: string) => boolean;
}

const key = (extensionId: string, tabId: number) => `${extensionId}\n${tabId}`;
const UNKNOWN_SUFFIX = `\n${TAB_ID_NONE}`;
const EMPTY_FROM: { held?: string } = {};

/** how many main frames of no known tab are held at most (each its matches) */
const HELD = 256;

export class ActionTracker {
	private tracked = new Map<string, Tracked>();
	private pending = new Map<string, Tracked>();
	/** main frames' matches held for a tab not yet known, by extension and the navigation's key */
	private held = new Map<string, Tracked>();

	constructor(private hooks: TrackerHooks) {}

	private now() {
		return this.hooks.now?.() ?? Date.now();
	}

	/** ActionTracker::OnRuleMatched */
	onRuleMatched(action: DnrAction, request: DnrRequest) {
		const requestTab = request.tabId ?? TAB_ID_NONE;
		const tabId =
			requestTab !== TAB_ID_NONE &&
			this.hooks.validTab &&
			!this.hooks.validTab(requestTab)
				? TAB_ID_NONE
				: requestTab;
		if (this.hooks.debug) {
			const rawMethod = request.method;
			const method =
				rawMethod === undefined || rawMethod === 'GET'
					? 'GET'
					: rawMethod === 'POST' ||
						  rawMethod === 'HEAD' ||
						  rawMethod === 'PUT' ||
						  rawMethod === 'DELETE' ||
						  rawMethod === 'OPTIONS' ||
						  rawMethod === 'PATCH'
						? rawMethod
						: rawMethod.toUpperCase();
			const details: RequestDetails = {
				requestId: request.requestId ?? '',
				url: request.url,
				method,
				frameId: request.frameId ?? (request.type === 'main_frame' ? 0 : -1),
				parentFrameId: request.parentFrameId ?? -1,
				tabId,
				type: request.type,
			};
			if (request.initiator) details.initiator = request.initiator;
			if (request.documentId) details.documentId = request.documentId;
			this.hooks.debug(action.extensionId, {
				rule: { ruleId: action.ruleId, rulesetId: action.rulesetId },
				request: details,
			});
		}
		const record = this.hooks.canRecord(action.extensionId, tabId);
		const isCountable =
			action.type !== 'allow' && action.type !== 'allowAllRequests';
		if (request.type === 'main_frame') {
			if (!record && !isCountable) return;
			// held for the navigation's commit; one of no known tab for the tab
			// its document is placed in (counted too, onMainFramePlaced)
			const heldKey =
				tabId === TAB_ID_NONE && request.held
					? `${action.extensionId}\n${request.held}`
					: null;
			const map = heldKey ? this.held : this.pending;
			const pendingKey = heldKey ?? key(action.extensionId, tabId);
			let info = map.get(pendingKey);
			if (!info) {
				map.set(pendingKey, (info = { rules: [], actionCount: 0 }));
				if (this.held.size > HELD) {
					let removed = 0;
					const target = Math.max(1, HELD >> 3);
					for (const oldest of this.held.keys()) {
						this.held.delete(oldest);
						if (++removed >= target) break;
					}
				}
			}
			if (record)
				info.rules.push({
					rule: { ruleId: action.ruleId, rulesetId: action.rulesetId },
					timeStamp: this.now(),
					tabId,
				});
			if (isCountable) info.actionCount++;
			return;
		}
		const count = tabId !== TAB_ID_NONE && isCountable;
		if (!record && !count) return;
		const trackedKey = key(action.extensionId, tabId);
		let info = this.tracked.get(trackedKey);
		if (!info)
			this.tracked.set(trackedKey, (info = { rules: [], actionCount: 0 }));
		if (record)
			info.rules.push({
				rule: { ruleId: action.ruleId, rulesetId: action.rulesetId },
				timeStamp: this.now(),
				tabId,
			});
		if (count) {
			info.actionCount++;
			if (this.hooks.useBadge?.(action.extensionId))
				this.hooks.badge?.(action.extensionId, tabId, info.actionCount);
		}
	}

	/**
	 * ResetTrackedInfoForTab: a main frame commits in the tab. `from.held`:
	 * the key its matches were held under (a navigation whose tab was told
	 * only once it committed)
	 */
	onMainFrameCommitted(
		tabId: number,
		extensionIds: Iterable<string>,
		from: { held?: string } = EMPTY_FROM,
	) {
		this.transferToUnknown(tabId);
		for (const extensionId of extensionIds) {
			const map = from.held ? this.held : this.pending;
			const pendingKey = from.held
				? `${extensionId}\n${from.held}`
				: key(extensionId, tabId);
			const info = map.get(pendingKey) ?? {
				rules: [],
				actionCount: 0,
			};
			map.delete(pendingKey);
			if (from.held) for (const rule of info.rules) rule.tabId = tabId;
			this.tracked.set(key(extensionId, tabId), info);
			if (this.hooks.useBadge?.(extensionId))
				this.hooks.badge?.(extensionId, tabId, info.actionCount);
		}
	}

	/** a main frame held for a tab that is never told */
	dropHeld(held: string) {
		const suffix = `\n${held}`;
		for (const heldKey of this.held.keys())
			if (heldKey.endsWith(suffix)) this.held.delete(heldKey);
	}

	/** a navigation that never commits */
	clearPending(tabId: number) {
		const suffix = `\n${tabId}`;
		for (const pendingKey of this.pending.keys())
			if (pendingKey.endsWith(suffix)) this.pending.delete(pendingKey);
	}

	private transferToUnknown(tabId: number) {
		if (tabId === TAB_ID_NONE) return;
		const suffix = `\n${tabId}`;
		for (const [trackedKey, info] of this.tracked) {
			if (!trackedKey.endsWith(suffix) || !info.rules.length) continue;
			const extensionId = trackedKey.slice(0, -suffix.length);
			const unknownKey = key(extensionId, TAB_ID_NONE);
			let unknown = this.tracked.get(unknownKey);
			if (!unknown)
				this.tracked.set(unknownKey, (unknown = { rules: [], actionCount: 0 }));
			const rules = info.rules;
			for (let i = 0; i < rules.length; i++) unknown.rules.push(rules[i]);
			rules.length = 0;
		}
	}

	/** ClearTabData: the tab closed */
	onTabRemoved(tabId: number) {
		this.transferToUnknown(tabId);
		if (tabId !== TAB_ID_NONE) {
			const suffix = `\n${tabId}`;
			for (const trackedKey of this.tracked.keys())
				if (trackedKey.endsWith(suffix)) this.tracked.delete(trackedKey);
		}
		this.clearPending(tabId);
	}

	clearExtension(extensionId: string) {
		const prefix = `${extensionId}\n`;
		for (const trackedKey of this.tracked.keys())
			if (trackedKey.startsWith(prefix)) this.tracked.delete(trackedKey);
		for (const pendingKey of this.pending.keys())
			if (pendingKey.startsWith(prefix)) this.pending.delete(pendingKey);
		for (const heldKey of this.held.keys())
			if (heldKey.startsWith(prefix)) this.held.delete(heldKey);
	}

	/** TrimRulesFromNonActiveTabs */
	private trim() {
		const cutoff = this.now() - NON_ACTIVE_TAB_RULE_LIFESPAN_MS;
		for (const [trackedKey, info] of this.tracked) {
			if (!trackedKey.endsWith(UNKNOWN_SUFFIX)) continue;
			const rules = info.rules;
			let write = 0;
			for (let i = 0; i < rules.length; i++) {
				if (rules[i].timeStamp > cutoff) rules[write++] = rules[i];
			}
			rules.length = write;
		}
	}

	/** ActionTracker::GetMatchedRules */
	getMatchedRules(
		extensionId: string,
		tabId?: number,
		minTimeStamp = 0,
	): MatchedRuleInfo[] {
		this.trim();
		const out: MatchedRuleInfo[] = [];
		const take = (info: Tracked | undefined, tab: number) => {
			if (!info?.rules.length) return;
			const rules = info.rules;
			for (let i = 0; i < rules.length; i++) {
				const rule = rules[i];
				if (rule.timeStamp >= minTimeStamp)
					out.push({
						rule: { ...rule.rule },
						timeStamp: rule.timeStamp,
						tabId: tab,
					});
			}
		};
		if (tabId !== undefined)
			take(this.tracked.get(key(extensionId, tabId)), tabId);
		else {
			const prefix = `${extensionId}\n`;
			for (const [trackedKey, info] of this.tracked) {
				if (trackedKey.startsWith(prefix))
					take(info, Number(trackedKey.slice(prefix.length)));
			}
		}
		return out;
	}

	actionCount(extensionId: string, tabId: number): number {
		return this.tracked.get(key(extensionId, tabId))?.actionCount ?? 0;
	}

	/** IncrementActionCountForTab (setExtensionActionOptions' tabUpdate) */
	incrementActionCount(extensionId: string, tabId: number, increment: number) {
		const trackedKey = key(extensionId, tabId);
		let info = this.tracked.get(trackedKey);
		if (!info)
			this.tracked.set(trackedKey, (info = { rules: [], actionCount: 0 }));
		const next = Math.max(info.actionCount + increment, 0);
		if (next === info.actionCount) return;
		info.actionCount = next;
		this.hooks.badge?.(extensionId, tabId, next);
	}
}
