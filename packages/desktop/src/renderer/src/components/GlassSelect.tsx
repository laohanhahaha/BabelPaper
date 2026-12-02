import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { IconCheck, IconChevronDown } from './icons';

export interface GlassSelectOption<T extends string = string> {
  value: T;
  label: string;
  desc?: string;
  badge?: string;
}

export interface GlassSelectProps<T extends string = string> {
  value: T;
  options: readonly GlassSelectOption<T>[];
  onChange: (value: T) => void;
  variant?: 'pill' | 'cell' | 'compact';
  align?: 'left' | 'right';
  menuMinWidth?: number;
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
}

export function GlassSelect<T extends string = string>({
  value,
  options,
  onChange,
  variant = 'pill',
  align = 'right',
  menuMinWidth,
  ariaLabel,
  disabled = false,
  className,
}: GlassSelectProps<T>) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState<number>(() =>
    Math.max(0, options.findIndex((o) => o.value === value)),
  );
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const [openedUp, setOpenedUp] = useState(false);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selectedIndex = Math.max(0, options.findIndex((o) => o.value === value));
  const selectedOption = options[selectedIndex] ?? options[0];
  const hasDesc = options.some((o) => Boolean(o.desc));

  const commit = (idx: number) => {
    const opt = options[idx];
    if (!opt) return;
    if (opt.value !== value) onChange(opt.value);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const openMenu = (initialIdx?: number) => {
    if (disabled || options.length === 0) return;
    setActiveIdx(initialIdx ?? selectedIndex);
    setOpen(true);
  };

  const updatePosition = () => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 12;
    const gap = 6;

    const minW = menuMinWidth ?? (hasDesc ? 268 : variant === 'compact' ? 144 : 204);
    const width = Math.min(Math.max(rect.width, minW), Math.min(340, vw - pad * 2));

    let left = align === 'right' ? rect.right - width : rect.left;
    left = Math.max(pad, Math.min(left, vw - width - pad));

    const estimatedItemH = hasDesc ? 50 : 34;
    const estimatedHeight = Math.min(320, options.length * estimatedItemH + 12);
    const spaceBelow = Math.max(0, vh - rect.bottom - pad - gap);
    const spaceAbove = Math.max(0, rect.top - pad - gap);

    const flipUp = spaceBelow < Math.min(estimatedHeight, 190) && spaceAbove > spaceBelow;
    const maxHeight = Math.max(120, Math.min(320, flipUp ? spaceAbove : spaceBelow));

    setOpenedUp(flipUp);
    setMenuStyle(
      flipUp
        ? {
            left,
            bottom: vh - rect.top + gap,
            width,
            maxHeight,
          }
        : {
            left,
            top: rect.bottom + gap,
            width,
            maxHeight,
          },
    );
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const raf = requestAnimationFrame(() => {
      const activeEl = menuRef.current?.querySelector<HTMLElement>('[data-active="true"]');
      activeEl?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, options.length, hasDesc, align, menuMinWidth]);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((prev) => (prev + 1) % options.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((prev) => (prev - 1 + options.length) % options.length);
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx(0);
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx(options.length - 1);
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        commit(activeIdx);
        return;
      }
      if (e.key === 'Tab') {
        setOpen(false);
      }
    };

    const onScrollOrResize = (e: Event) => {
      if (e.target && menuRef.current?.contains(e.target as Node)) return;
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect || rect.bottom < 0 || rect.top > window.innerHeight) {
        setOpen(false);
        return;
      }
      updatePosition();
    };

    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open, activeIdx, options]);

  useEffect(() => {
    if (!open) return;
    const activeEl = menuRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={ariaLabel}
        disabled={disabled}
        className={`gs-trigger gs-${variant}${open ? ' open' : ''}${className ? ` ${className}` : ''}`}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={(e) => {
          if (open) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openMenu();
          }
        }}
      >
        <span className="gs-trigger-label">{selectedOption?.label ?? ''}</span>
        <span className="gs-trigger-chevron" aria-hidden="true">
          <IconChevronDown size={variant === 'compact' ? 11 : 13} />
        </span>
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            id={listId}
            role="listbox"
            aria-label={ariaLabel}
            data-glass-select-open="true"
            className={`gs-menu${openedUp ? ' up' : ' down'}`}
            style={menuStyle}
          >
            <div className="gs-menu-scroll">
              {options.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isActive = idx === activeIdx;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-active={isActive ? 'true' : undefined}
                    className={`gs-option${isSelected ? ' selected' : ''}${isActive ? ' active' : ''}`}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => commit(idx)}
                  >
                    <span className="gs-option-text">
                      <span className="gs-option-head">
                        <span className="gs-option-label">{opt.label}</span>
                        {opt.badge && <span className="gs-option-badge">{opt.badge}</span>}
                      </span>
                      {opt.desc && <span className="gs-option-desc">{opt.desc}</span>}
                    </span>
                    <span className="gs-option-check" aria-hidden="true">
                      {isSelected && <IconCheck size={13} />}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
