import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { IconAlert, IconClose } from './icons';

/** Blocking engine problems (bad key, no quota, parse error) as a top banner; passive status lives in the status bar. */
export function Notices() {
  const all = useDocumentStore((s) => s.notices);
  const dismiss = useDocumentStore((s) => s.dismissNotice);
  const engine = useDocumentStore((s) => s.engine);
  const docId = useDocumentStore((s) => s.doc?.docId);
  const notices = all.filter((n) => n.blocking || n.code === 'parse');
  // Keep empty wrapper so `.app`'s grid row (`auto`) collapses to 0px while `<main>` stays in `1fr`.
  return (
    <div className="notices">
      {notices.map((n) => (
        <div key={n.id} className={`notice code-${n.code}`}>
          <IconAlert size={16} />
          <span>{n.message}</span>
          {(n.code === 'auth' || n.code === 'quota') && (
            <>
              <button className="btn" onClick={() => useUiStore.getState().set({ settingsOpen: true })}>
                打开设置
              </button>
              {engine?.resume && docId && (
                <button
                  className="btn"
                  onClick={() => {
                    dismiss(n.id);
                    void engine.resume?.(docId);
                  }}
                >
                  继续翻译
                </button>
              )}
            </>
          )}
          <button className="icon-btn" onClick={() => dismiss(n.id)} aria-label="关闭">
            <IconClose size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
