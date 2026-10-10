import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { IconAlert, IconClose } from './icons';

/** Blocking engine problems (bad key, no quota) as a banner; transient ones live in the status bar. */
export function Notices() {
  const all = useDocumentStore((s) => s.notices);
  const dismiss = useDocumentStore((s) => s.dismissNotice);
  const notices = all.filter((n) => n.blocking || n.code === 'parse');
  // Always rendered: the app grid reserves a row for it.
  return (
    <div className="notices">
      {notices.map((n) => (
        <div key={n.id} className={`notice code-${n.code}`}>
          <IconAlert size={16} />
          <span>{n.message}</span>
          {(n.code === 'auth' || n.code === 'quota') && (
            <button className="btn" onClick={() => useUiStore.getState().set({ settingsOpen: true })}>
              打开设置
            </button>
          )}
          <button className="icon-btn" onClick={() => dismiss(n.id)} aria-label="关闭">
            <IconClose size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
