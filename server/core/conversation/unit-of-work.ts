/**
 * 单元工作：组件内唯一的「副作用壳」。
 *
 * 只解决一件事——失败时把自己登记的资源逆序还回去。没有作用域树、没有级联、
 * 没有跨调用传播：一次转换一层，`rename` 之后就没有可回滚的东西了。
 */

export interface UnitOfWork {
	/** 登记一个回滚动作（重复调用按登记顺序记录，回滚时逆序执行）。 */
	onCleanup(cleanup: () => void | Promise<void>): void;
	/** 标记成功：清空回滚栈。此后登记的 cleanup 直接丢弃（已经没有要回滚的东西）。 */
	commit(): void;
}

export async function withUnitOfWork<T>(fn: (unit: UnitOfWork) => Promise<T>): Promise<T> {
	let cleanups: (() => void | Promise<void>)[] = [];
	let committed = false;
	const unit: UnitOfWork = {
		onCleanup(cleanup) {
			if (committed) return;
			cleanups.push(cleanup);
		},
		commit() {
			committed = true;
			cleanups = [];
		},
	};
	/** 逆序回滚；单个清理失败不许盖掉原始错误（否则真正的病灶会被噪音埋了）。 */
	const rollback = async (): Promise<void> => {
		for (const cleanup of [...cleanups].reverse()) {
			try {
				await cleanup();
			} catch {}
		}
	};
	try {
		const result = await fn(unit);
		// 正常返回但没 `commit()` = 这次单元工作没提交（例如验证没过走了降级）：
		// 未提交的副作用必须还回去，否则 tmp 文件会留在目标目录旁边。
		if (!committed) await rollback();
		return result;
	} catch (error) {
		await rollback();
		throw error;
	}
}
