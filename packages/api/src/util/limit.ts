// プロセス内の同時実行数制限。max 件まで同時に走らせ、超えた分は FIFO で待たせる。
// マルチプロセスでは効かない（api は単一プロセス前提）。
export function createLimiter(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiters: Array<() => void> = [];

  // 枠が空いたら、新しい呼び出しより先に最古の待機者へ枠ごと引き渡す（active は減らさない）
  const release = () => {
    const next = waiters.shift();
    if (next) next();
    else active--;
  };

  return async <T>(fn: () => Promise<T>): Promise<T> => {
    // 待機者がいる間は空きがあっても追い越さない
    if (active < max && waiters.length === 0) {
      active++;
    } else {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    try {
      // 同期 throw も try 内で拾い、reject として返す
      return await fn();
    } finally {
      release();
    }
  };
}
