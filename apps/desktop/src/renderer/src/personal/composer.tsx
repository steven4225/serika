import React, { useLayoutEffect, useState, type ReactNode, type RefObject, type TextareaHTMLAttributes } from "react";
export { SerikaPromptOptions as PersonalPromptOptions } from "../ui-kit/prompt-editor.js";

/** Presentation only: draft, IME, approval and submit decisions remain owned by App. */
export function PersonalPromptEditor({
  inputRef,
  value,
  topContent,
  notice,
  leadingActions,
  submitControl,
  hidden,
  className,
  onDropFiles,
  ...inputProps
}: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "hidden"> & {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  topContent?: ReactNode;
  notice?: string | null;
  leadingActions: ReactNode;
  submitControl: ReactNode;
  hidden?: boolean;
  onDropFiles?: (files: File[]) => void;
}) {
  const [dragging, setDragging] = useState(false);
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input || hidden) return;
    input.style.height = "0px";
    input.style.height = `${Math.min(160, Math.max(44, input.scrollHeight))}px`;
  }, [value, hidden, inputRef]);
  const hasFiles = (transfer: DataTransfer | null) => !!transfer && Array.from(transfer.types).includes("Files");
  return <div
    className={`personal-composer${dragging ? " is-drag-over" : ""}`}
    hidden={hidden}
    onDragOver={event => {
      if (!onDropFiles || !hasFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      if (!dragging) setDragging(true);
    }}
    onDragLeave={event => {
      if (!dragging) return;
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
    }}
    onDrop={event => {
      if (!onDropFiles || !hasFiles(event.dataTransfer)) return;
      event.preventDefault();
      setDragging(false);
      const files = Array.from(event.dataTransfer.files ?? []);
      if (files.length) onDropFiles(files);
    }}
  >
    {topContent || notice || dragging ? <div className="personal-composer-feedback">
      {dragging ? <p className="personal-composer-drop-hint" role="status">松开以添加 PNG、JPG、TXT 或 MD 附件</p> : null}
      {topContent}
      {notice ? <p className="personal-composer-notice" role="status">{notice}</p> : null}
    </div> : null}
    <div className="personal-composer-pill">
      <div className="personal-composer-leading">{leadingActions}</div>
      <textarea {...inputProps} className={`personal-chat-input${className ? ` ${className}` : ""}`} ref={inputRef} value={value} rows={1} />
      <div className="personal-composer-submit">{submitControl}</div>
    </div>
  </div>;
}
