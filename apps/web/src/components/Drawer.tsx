import type { ReactNode } from "react";

export function Drawer({
  open,
  title,
  eyebrow,
  children,
  onClose,
}: {
  open: boolean;
  title: string;
  eyebrow: string;
  children: ReactNode;
  onClose: () => void;
}) {
  return (
    <>
      <button
        className={`drawer-scrim${open ? " is-open" : ""}`}
        type="button"
        aria-label="关闭面板"
        aria-hidden={!open}
        tabIndex={open ? 0 : -1}
        onClick={onClose}
      />
      <aside
        className={`drawer${open ? " is-open" : ""}`}
        aria-hidden={!open}
        inert={!open}
      >
        <header>
          <div>
            <span>{eyebrow}</span>
            <h2>{title}</h2>
          </div>
          <button className="close-button" type="button" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </header>
        <div className="drawer-content">{children}</div>
      </aside>
    </>
  );
}
