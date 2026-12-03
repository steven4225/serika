import React, { useState } from "react";
import type { AppInfo, HerdrPane, HerdrSession } from "../../shared/ui-contract.js";

/** Explains an empty lookup, so 查找会话 and session selection never look like they did nothing. */
export function herdrEmptyNotices(state: { searched: boolean; loading: boolean; sessions: number; session: string; panes: number }) {
  return {
    sessions: state.searched && !state.loading && state.sessions === 0 ? "没有找到 Herdr 会话。不会自动启动 Herdr；请先在终端里启动会话，再重新查找。" : null,
    panes: state.session !== "" && !state.loading && state.panes === 0 ? "这个会话里没有可用终端。换一个会话，或在该会话中打开终端后重新查找。" : null,
  };
}

export function HerdrTargetSetting({ info, busy }: { info: AppInfo; busy: boolean }) {
  const [sessions, setSessions] = useState<HerdrSession[]>([]);
  const [panes, setPanes] = useState<HerdrPane[]>([]);
  const [session, setSession] = useState("");
  const [paneId, setPaneId] = useState("");
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (typeof window === "undefined" || !window.runloom.listHerdrSessions || !window.runloom.listHerdrPanes || !window.runloom.setHerdrTarget) return null;
  const locked = busy || loading || !!info.runtimeRecovery || !info.projectDirectory;
  const perform = async (action: () => Promise<void>) => {
    setLoading(true); setError(null);
    try { await action(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setLoading(false); }
  };
  const pane = panes.find(item => item.paneId === paneId);
  const notices = herdrEmptyNotices({ searched, loading, sessions: sessions.length, session, panes: panes.length });
  return <section className="setting-block" aria-label="Herdr 终端目标">
    <div className="setting-head">
      <strong>Herdr 终端目标</strong>
      <div className="memory-actions">
        <button type="button" className="btn-secondary" disabled={locked} onClick={() => void perform(async () => { setSession(""); setPaneId(""); setPanes([]); setSessions([]); setSessions(await window.runloom.listHerdrSessions!()); setSearched(true); })}>查找会话</button>
        {info.terminalTarget ? <button type="button" className="btn-danger" disabled={locked} onClick={() => void perform(() => window.runloom.setHerdrTarget!({ target: null, expected: info.terminalTarget! }))}>解除目标</button> : null}
      </div>
    </div>
    <p className="setting-status">{info.terminalTarget ? `已选择：${info.terminalTarget.session} / ${info.terminalTarget.paneId}` : "尚未选择终端"}</p>
    <p className="hint">绑定一个运行中的 Herdr 终端，供桌面与 Telegram 读写协作。</p>
    <details className="capability-technical"><summary>技术详情</summary>
      <p className="hint">桌面和 Telegram 的结构化 get、read、wait 免逐条确认，每次先核对终端身份；不匹配就停下要求重选。同一目标的 prompt、input、stop 在当前任务内批准一次后沿用。通用本机 CLI 按工作目录批准一次后沿用。不会自动启动 Herdr，也不会使用聚焦终端。</p>
    </details>
    {notices.sessions ? <p role="status">{notices.sessions}</p> : null}
    {sessions.length ? <label>会话<select aria-label="Herdr 会话" disabled={locked} value={session} onChange={event => {
      const name = event.target.value; setSession(name); setPaneId(""); setPanes([]);
      if (name) void perform(async () => { setPanes(await window.runloom.listHerdrPanes!(name)); });
    }}><option value="">请选择会话</option>{sessions.map(item => <option key={item.name} value={item.name} disabled={!item.running}>{item.name}{item.running ? "" : "（未运行）"}</option>)}</select></label> : null}
    {session && !loading ? <label>终端<select aria-label="Herdr 终端" disabled={locked} value={paneId} onChange={event => setPaneId(event.target.value)}>
      <option value="">请选择终端</option>{panes.map(item => <option key={item.paneId} value={item.paneId}>{item.paneId}{item.title ? ` · ${item.title}` : ""}</option>)}
    </select></label> : null}
    {notices.panes ? <p role="status">{notices.panes}</p> : null}
    {pane ? <div className="actions"><button type="button" className="btn-primary" disabled={locked} onClick={() => void perform(() => window.runloom.setHerdrTarget!({ target: { session, paneId: pane.paneId, terminalId: pane.terminalId }, expected: info.terminalTarget ?? null }))}>确认选择此终端</button></div> : null}
    {loading ? <p role="status">正在读取终端目标…</p> : null}
    {error ? <p role="alert" className="error">{error}</p> : null}
  </section>;
}
