import { useCallback, useEffect, useRef, useState } from "react";
import { apiDelete, apiGet, apiPost } from "../lib/api";
import type { ApikeyEntry, CreatedApikey } from "../lib/api";

// ISO 文字列の先頭 10 文字 (日付) だけ出す。SSR とブラウザでタイムゾーンが違っても表示がずれない
const day = (iso: string) => iso.slice(0, 10);

export function ApikeyManager({
  initialKeys,
}: {
  initialKeys: ApikeyEntry[];
}) {
  const [keys, setKeys] = useState<ApikeyEntry[]>(initialKeys);
  const [error, setError] = useState<string | null>(null);
  // 作成直後の key の全体。一覧とは別にここだけで持ち、Dismiss か削除の成功でだけ消す
  const [created, setCreated] = useState<CreatedApikey | null>(null);
  const [copied, setCopied] = useState(false);
  const [issuing, setIssuing] = useState(false);
  // 再描画前の連続クリックを止める (disabled は次の描画まで効かない)
  const issuingRef = useRef(false);
  // 今表示している key。非同期処理の完了時に「いま」の値と照らすための ref (state は古い render の値になる)
  const createdRef = useRef<CreatedApikey | null>(null);
  // 一覧の取得の世代。最新以外の結果とエラーは捨てる
  const reloadSeq = useRef(0);
  // コピー操作の世代。Dismiss や次のコピーで進めて、遅れて届いた結果を捨てる
  const copySeq = useRef(0);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopiedTimer = () => {
    if (copiedTimer.current !== null) {
      clearTimeout(copiedTimer.current);
      copiedTimer.current = null;
    }
  };

  useEffect(() => clearCopiedTimer, []);

  const showCreated = (k: CreatedApikey) => {
    createdRef.current = k;
    setCreated(k);
  };

  const clearCreated = () => {
    createdRef.current = null;
    copySeq.current += 1;
    clearCopiedTimer();
    setCopied(false);
    setCreated(null);
  };

  const reload = useCallback(async () => {
    const seq = ++reloadSeq.current;
    try {
      const { apikeys } = await apiGet<{ apikeys: ApikeyEntry[] }>(
        "/api/apikey",
      );
      if (seq !== reloadSeq.current) return;
      setKeys(apikeys);
    } catch {
      if (seq !== reloadSeq.current) return;
      setError("failed to load api keys");
    }
  }, []);

  const onIssue = async () => {
    if (issuingRef.current || createdRef.current) return;
    issuingRef.current = true;
    setIssuing(true);
    setError(null);
    try {
      const { apikey } = await apiPost<{ apikey: CreatedApikey }>(
        "/api/apikey",
        {},
      );
      // 一覧の更新より先に表示する。更新に失敗しても key は残る。
      // createdRef を先に入れてから issuingRef を外すので、間に隙間は無い
      showCreated(apikey);
    } catch {
      setError("failed to issue a key");
      return;
    } finally {
      issuingRef.current = false;
      setIssuing(false);
    }
    // 一覧の更新は POST の完了とは切り離す (遅くても Dismiss 後に作り直せる)
    await reload();
  };

  const onRevoke = async (k: ApikeyEntry) => {
    if (!confirm(`Revoke "${k.name}"?`)) return;
    setError(null);
    try {
      await apiDelete(`/api/apikey/${k.id}`);
      // 完了時点で表示中の key と比べる (クリック時の created は古いことがある)
      if (createdRef.current?.id === k.id) clearCreated();
      await reload();
    } catch {
      setError("failed to revoke the key");
    }
  };

  const onCopy = async () => {
    if (!created) return;
    const seq = ++copySeq.current;
    clearCopiedTimer();
    setError(null);
    setCopied(false);
    try {
      // http など clipboard が無い環境では TypeError になり、下の catch に入る
      await navigator.clipboard.writeText(created.key);
      if (seq !== copySeq.current) return;
      setCopied(true);
      copiedTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      if (seq !== copySeq.current) return;
      setError("failed to copy the key");
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onIssue}
          disabled={issuing || created !== null}
          className="rounded bg-blue-600 px-3 py-1.5 text-sm font-medium hover:bg-blue-500 disabled:opacity-50"
        >
          New key
        </button>
        {error && <span className="text-sm text-red-400">{error}</span>}
      </div>
      {created && (
        <div className="flex flex-col gap-2 rounded border border-yellow-700 px-3 py-2 text-sm">
          <p className="text-yellow-400">This key is shown only once.</p>
          <code className="select-all break-all font-mono text-xs">
            {created.key}
          </code>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onCopy}
              className="rounded bg-blue-600 px-3 py-1 text-xs font-medium hover:bg-blue-500"
            >
              Copy
            </button>
            <button
              type="button"
              onClick={clearCreated}
              className="text-xs text-neutral-400 hover:text-neutral-100"
            >
              Dismiss
            </button>
            {copied && <span className="text-xs text-green-400">copied!</span>}
          </div>
        </div>
      )}
      <ul className="flex flex-col gap-2">
        {keys.map((k) => (
          <li
            key={k.id}
            className="flex items-center gap-3 rounded border border-neutral-800 px-3 py-2 text-sm"
          >
            <span className="w-32 truncate font-medium">{k.name}</span>
            <span className="font-mono text-xs text-neutral-400">
              {k.key_prefix === null ? "—" : `${k.key_prefix}…`}
            </span>
            <span className="text-xs text-neutral-500">{day(k.created)}</span>
            <span className="flex-1 text-xs text-neutral-500">
              {k.last_used ? day(k.last_used) : "never"}
            </span>
            <button
              type="button"
              onClick={() => onRevoke(k)}
              className="text-xs text-red-400 hover:text-red-300"
            >
              Revoke
            </button>
          </li>
        ))}
      </ul>
      {keys.length === 0 && (
        <p className="text-sm text-neutral-500">No api keys.</p>
      )}
    </div>
  );
}
