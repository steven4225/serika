import { useState } from "react";
import type { AppInfo, DirectoryAuthorization } from "../../shared/ui-contract.js";
import { SettingPaths, SettingSaveBar } from "./setting-paths.js";

/** The single place that grants file and sandbox Shell access to absolute directories. */
export function DirectorySettings({ info, busy }: { info: AppInfo; busy: boolean }) {
  const [directories, setDirectories] = useState<DirectoryAuthorization[]>(() => info.authorizedDirectories.map(item => ({ ...item })));
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canPick = typeof window !== "undefined" && typeof window.runloom.pickDirectory === "function";
  const locked = busy || saving || picking || !!info.runtimeRecovery || !info.configPath || typeof window === "undefined" || !window.runloom.setAuthorizedDirectories;
  const changed = JSON.stringify(directories) !== JSON.stringify(info.authorizedDirectories);
  const pickForRow = async (index: number | null) => {
    if (!canPick || locked) return;
    setPicking(true); setError(null);
    try {
      const currentPath = index !== null ? directories[index]?.path.trim() : "";
      const selected = await window.runloom.pickDirectory!({ title: "选择要授权的文件夹", ...(currentPath ? { defaultPath: currentPath } : {}) });
      if (!selected) return;
      if (index === null) setDirectories(current => [...current, { path: selected, access: "read" }]);
      else setDirectories(current => current.map((entry, position) => position === index ? { ...entry, path: selected } : entry));
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setPicking(false); }
  };
  const apply = async () => {
    setSaving(true); setError(null);
    try { await window.runloom.setAuthorizedDirectories!({ directories, expectedDirectories: info.authorizedDirectories }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setSaving(false); }
  };
  return <section className="setting-block" aria-label="持久目录授权">
    <strong>持久目录授权</strong>
    <p className="hint">文件和沙箱命令仅可访问以下授权目录，保存后立即生效。</p>
    <SettingPaths label="已授权目录">
      {directories.length === 0 ? <p className="hint">未授权任何目录。</p> : null}
      {directories.map((item, index) => <div className="setting-path-row" key={index}>
        <input aria-label={`目录 ${index + 1} 路径`} placeholder="绝对目录路径" value={item.path} disabled={locked} onChange={event => setDirectories(current => current.map((entry, position) => position === index ? { ...entry, path: event.target.value } : entry))} />
        {canPick ? <button type="button" className="btn-secondary" disabled={locked} aria-label={`浏览目录 ${index + 1}`} onClick={() => void pickForRow(index)}>浏览…</button> : null}
        <select aria-label={`目录 ${index + 1} 权限`} value={item.access} disabled={locked} onChange={event => { const access = event.target.value === "read" ? "read" : "readwrite"; setDirectories(current => current.map((entry, position) => position === index ? { ...entry, access } : entry)); }}><option value="read">读</option><option value="readwrite">读写</option></select>
        <button type="button" className="btn-danger" disabled={locked} aria-label={`删除目录 ${index + 1}`} onClick={() => setDirectories(current => current.filter((_, position) => position !== index))}>删除</button>
      </div>)}
    </SettingPaths>
    <details className="capability-technical"><summary>技术详情</summary>
      <p className="hint">嵌套目录采用最深层权限，受保护的控制文件始终不可修改；单次工具批准不能扩大目录范围，更改在重启后保留。</p>
    </details>
    <SettingSaveBar changed={changed} unsaved="有未保存的目录更改。" error={error}
      secondary={<>{canPick ? <button type="button" className="btn-secondary" disabled={locked} onClick={() => void pickForRow(null)}>{picking ? "选择中…" : "选择文件夹…"}</button> : null}<button type="button" className="btn-secondary" disabled={locked} onClick={() => setDirectories(current => [...current, { path: "", access: "read" }])}>手动添加路径</button></>}
      save={{ label: saving ? "正在应用…" : "保存目录授权", disabled: locked || !changed, onSave: () => void apply() }} />
  </section>;
}
