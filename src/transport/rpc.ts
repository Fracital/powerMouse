// Minimal promise-based RPC over any postMessage-style channel.
// Adapted from scramjet's @mercuryworkshop/rpc (workspace package, not on npm).

export type RpcDescription = {
	[method: string]: [args: any, returnType: any] | [args: any] | [];
};

export type MethodsDefinition<Description extends RpcDescription> = {
	[Method in keyof Description]: (
		...args: Description[Method] extends [infer A, ...any[]] ? [A] : []
	) => Description[Method] extends [any, infer R]
		? Promise<[R, Transferable[]]>
		: Promise<void>;
};

export type SendRaw = (data: any, transfer: Transferable[]) => void;

const EMPTY_TRANSFER: Transferable[] = [];

export class RpcHelper<
	Local extends RpcDescription,
	Remote extends RpcDescription,
> {
	private counter = 0;
	private pending = new Map<
		number,
		{
			resolve: (value: any) => void;
			reject: (reason?: unknown) => void;
			timer?: ReturnType<typeof setTimeout>;
		}
	>();
	/** set by abort(): the channel is dead and every later call fails with this at once */
	private aborted?: string;
	constructor(
		private methods: MethodsDefinition<Local>,
		private id: string,
		private sendRaw: SendRaw,
	) {}
	receive(data: unknown) {
		if (typeof data !== 'object' || data === null) return;
		const dt = (data as Record<string, any>)[this.id];
		if (typeof dt !== 'object' || dt === null) return;

		if (dt.$type === 'response') {
			const cb = this.pending.get(dt.$token);
			if (!cb) return;
			if (cb.timer !== undefined) clearTimeout(cb.timer);
			this.pending.delete(dt.$token);
			if (dt.$error !== undefined) cb.reject(new Error(dt.$error));
			else cb.resolve(dt.$data);
		} else if (dt.$type === 'request') {
			const method = dt.$method as keyof Local;
			const handler = this.methods[method] as unknown as
				| ((args: unknown) => Promise<[unknown, Transferable[]] | void>)
				| undefined;

			let result:
				| Promise<[unknown, Transferable[]] | void>
				| [unknown, Transferable[]]
				| void;
			try {
				if (!handler) throw new Error(`Unknown RPC method ${String(method)}`);
				result = handler(dt.$args);
			} catch (err) {
				this.sendRaw(
					{
						[this.id]: {
							$type: 'response',
							$token: dt.$token,
							$error: err instanceof Error ? err.message : String(err),
						},
					},
					EMPTY_TRANSFER,
				);
				return;
			}
			Promise.resolve(result)
				.then((r) => {
					this.sendRaw(
						{
							[this.id]: {
								$type: 'response',
								$token: dt.$token,
								$data: r ? r[0] : undefined,
							},
						},
						r ? r[1] : EMPTY_TRANSFER,
					);
				})
				.catch((err) => {
					this.sendRaw(
						{
							[this.id]: {
								$type: 'response',
								$token: dt.$token,
								$error: err instanceof Error ? err.message : String(err),
							},
						},
						EMPTY_TRANSFER,
					);
				});
		}
	}
	call<Method extends keyof Remote>(
		method: Method,
		args: Remote[Method][0],
		transfer: Transferable[] = EMPTY_TRANSFER,
		timeoutMs?: number,
	): Promise<Remote[Method][1]> {
		if (this.aborted !== undefined)
			return Promise.reject(new Error(this.aborted));
		const token = this.counter++;
		return new Promise((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			if (
				timeoutMs !== undefined &&
				Number.isFinite(timeoutMs) &&
				timeoutMs > 0
			) {
				timer = setTimeout(() => {
					if (!this.pending.delete(token)) return;
					reject(
						new Error(
							`RPC call "${String(method)}" timed out after ${timeoutMs}ms`,
						),
					);
				}, timeoutMs);
			}
			this.pending.set(token, { resolve, reject, timer });
			try {
				this.sendRaw(
					{
						[this.id]: {
							$type: 'request',
							$method: method,
							$args: args,
							$token: token,
						},
					},
					transfer,
				);
			} catch (err) {
				if (timer !== undefined) clearTimeout(timer);
				this.pending.delete(token);
				reject(err);
			}
		});
	}
	/**
	 * Reject every outstanding call, and every later one at once; used when
	 * the underlying port dies (a closed port swallows messages silently, so a
	 * call on it would otherwise wait forever).
	 */
	abort(reason: string) {
		this.aborted = reason;
		for (const { reject, timer } of this.pending.values()) {
			if (timer !== undefined) clearTimeout(timer);
			reject(new Error(reason));
		}
		this.pending.clear();
	}
	/**
	 * Resolves once no call is outstanding, looked at every `ms`: a channel
	 * being let go answers what it was asked before it closes
	 */
	async settled(ms = 50): Promise<void> {
		while (this.pending.size) await new Promise((wake) => setTimeout(wake, ms));
	}
}
