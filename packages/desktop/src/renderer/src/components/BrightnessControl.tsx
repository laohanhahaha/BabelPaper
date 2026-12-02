import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import {
  DEFAULT_DARK_BRIGHTNESS,
  DEFAULT_LIGHT_BRIGHTNESS,
  MAX_BRIGHTNESS,
  MIN_BRIGHTNESS,
  clampBrightness,
} from '../../../shared/ipc';
import { resolveEffectiveBrightness, useSettingsStore } from '../store/settingsStore';
import { IconBrightness } from './icons';

const PRESETS: ReadonlyArray<{ label: string; value: number }> = [
  { label: '夜读', value: 65 },
  { label: '柔和', value: 78 },
  { label: '护眼', value: 86 },
  { label: '标准', value: 100 },
];

export function BrightnessControl({ isDark }: { isDark: boolean }) {
  const settings = useSettingsStore((s) => s.settings);
  const saveSettings = useSettingsStore((s) => s.save);
  const previewBrightness = useSettingsStore((s) => s.previewBrightness);
  const setBrightnessDragging = useSettingsStore((s) => s.setBrightnessDragging);

  const [open, setOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [popStyle, setPopStyle] = useState<CSSProperties>({});

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const latestPctRef = useRef<number>(resolveEffectiveBrightness(settings, isDark));

  const mode: 'light' | 'dark' = isDark ? 'dark' : 'light';
  const currentPct = resolveEffectiveBrightness(settings, isDark);
  latestPctRef.current = currentPct;
  const fillPct = ((currentPct - MIN_BRIGHTNESS) / (MAX_BRIGHTNESS - MIN_BRIGHTNESS)) * 100;

  const commitValue = (pct: number) => {
    const clamped = clampBrightness(pct, isDark ? DEFAULT_DARK_BRIGHTNESS : DEFAULT_LIGHT_BRIGHTNESS);
    const cur = useSettingsStore.getState().settings;
    const next = isDark ? { ...cur, darkBrightness: clamped } : { ...cur, lightBrightness: clamped };
    void saveSettings(next);
  };

  const pctFromClientX = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return currentPct;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return Math.round(MIN_BRIGHTNESS + ratio * (MAX_BRIGHTNESS - MIN_BRIGHTNESS));
  };

  const updatePosition = () => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const width = 264;
    const pad = 12;
    const left = Math.max(pad, Math.min(rect.right - width, window.innerWidth - width - pad));
    setPopStyle({
      top: rect.bottom + 8,
      left,
      width,
    });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (triggerRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onResize = () => updatePosition();
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`tb-flat-btn tb-brightness-btn tactile${open ? ' active' : ''}${currentPct < 100 ? ' dimmed' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`调节${isDark ? '深色' : '浅色'}模式护眼亮度（当前 ${currentPct}%）`}
        onClick={() => setOpen((v) => !v)}
      >
        <IconBrightness size={14} />
        {currentPct < 100 && <span className="tb-brightness-pct">{currentPct}%</span>}
      </button>

      {open &&
        createPortal(
          <div
            ref={popRef}
            className="brightness-popover"
            role="dialog"
            aria-label="护眼亮度调节"
            style={popStyle}
          >
            <div className="br-head">
              <div className="br-title-group">
                <strong>护眼亮度</strong>
                <span className="br-mode-tag">{isDark ? '深色模式' : '浅色模式'}</span>
              </div>
              <span className="br-value">{currentPct}%</span>
            </div>

            <div
              ref={trackRef}
              className={`br-slider${dragging ? ' dragging' : ''}`}
              role="slider"
              tabIndex={0}
              aria-label={isDark ? '深色模式亮度' : '浅色模式亮度'}
              aria-valuemin={MIN_BRIGHTNESS}
              aria-valuemax={MAX_BRIGHTNESS}
              aria-valuenow={currentPct}
              aria-valuetext={`${currentPct}%`}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                setDragging(true);
                setBrightnessDragging(true);
                const nextPct = pctFromClientX(e.clientX);
                latestPctRef.current = nextPct;
                previewBrightness(mode, nextPct);
              }}
              onPointerMove={(e) => {
                if (!dragging) return;
                const nextPct = pctFromClientX(e.clientX);
                latestPctRef.current = nextPct;
                previewBrightness(mode, nextPct);
              }}
              onPointerUp={(e) => {
                if (!dragging) return;
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
                setDragging(false);
                setBrightnessDragging(false);
                commitValue(latestPctRef.current);
              }}
              onPointerCancel={() => {
                if (!dragging) return;
                setDragging(false);
                setBrightnessDragging(false);
                commitValue(latestPctRef.current);
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
                  e.preventDefault();
                  commitValue(currentPct - 4);
                } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  commitValue(currentPct + 4);
                }
              }}
            >
              <div
                className="br-slider-fill"
                style={{ width: `calc(${fillPct}% - ${(fillPct * 0.28).toFixed(2)}px + 28px)` }}
              />
              <div
                className="br-slider-thumb"
                style={{ left: `calc(${fillPct}% - ${(fillPct * 0.28).toFixed(2)}px + 14px)` }}
              />
            </div>

            <div className="br-presets">
              {PRESETS.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  className={`br-preset-btn tactile${currentPct === p.value ? ' on' : ''}`}
                  onClick={() => commitValue(p.value)}
                >
                  <span>{p.label}</span>
                  <em>{p.value}%</em>
                </button>
              ))}
            </div>

            <div className="br-foot">浅色与深色亮度独立记忆 · 黑切白自动柔和过渡</div>
          </div>,
          document.body,
        )}
    </>
  );
}
