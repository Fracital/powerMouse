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
	private idle: Array<() => void> | null = null;
	constructor(
		private methods: MethodsDefinition<Local>,
		private id: string,
		private sendRaw: SendRaw,
	) {}
	private notifyIdle() {
		if (this.pending.size || !this.idle) return;
		const waiters = this.idle;
		this.idle = null;
		for (let i = 0; i < waiters.length; i++) waiters[i]();
	}
	private replyError(token: unknown, err: unknown) {
		if (this.aborted !== undefined) return;
		try {
			this.sendRaw(
				{
					[this.id]: {
						$type: 'response',
						$token: token,
						$error: err instanceof Error ? err.message : String(err),
					},
				},
				EMPTY_TRANSFER,
			);
		} catch {
			// Channel may already be closed while replying.
		}
	}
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
			this.notifyIdle();
		} else if (dt.$type === 'request') {
			const method = dt.$method;
			const handler =
				typeof method === 'string' &&
				Object.prototype.hasOwnProperty.call(this.methods, method)
					? (this.methods[method as keyof Local] as unknown as
							| ((args: unknown) => Promise<[unknown, Transferable[]] | void>)
							| undefined)
					: undefined;

			let result:
				| Promise<[unknown, Transferable[]] | void>
				| [unknown, Transferable[]]
				| void;
			try {
				if (!handler) throw new Error(`Unknown RPC method ${String(method)}`);
				result = handler(dt.$args);
			} catch (err) {
				this.replyError(dt.$token, err);
				return;
			}
			Promise.resolve(result)
				.then((r) => {
					if (this.aborted !== undefined) return;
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
					this.replyError(dt.$token, err);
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
				timer = setTimeout(
					() => {
						if (!this.pending.delete(token)) return;
						reject(
							new Error(
								`RPC call "${String(method)}" timed out after ${timeoutMs}ms`,
							),
						);
						this.notifyIdle();
					},
					Math.min(timeoutMs, 0x7fffffff),
				);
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
				this.notifyIdle();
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
		if (this.pending.size) {
			const waiting = [...this.pending.values()];
			this.pending.clear();
			const error = new Error(reason);
			for (let i = 0; i < waiting.length; i++) {
				const { reject, timer } = waiting[i];
				if (timer !== undefined) clearTimeout(timer);
				reject(error);
			}
		}
		this.notifyIdle();
	}
	/**
	 * Resolves once no call is outstanding: a channel being let go answers what
	 * it was asked before it closes.
	 */
	async settled(_ms = 50): Promise<void> {
		while (this.pending.size)
			await new Promise<void>((wake) => {
				(this.idle ??= []).push(wake);
			});
	}
}
