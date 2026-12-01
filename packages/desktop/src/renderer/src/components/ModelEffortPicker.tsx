/**
 * Two-level Apple Liquid Crystal Model & Reasoning Effort Picker.
 *
 * Level 1 (`effort`):
 *  - Centered clickable header card showing the active reasoning tier (with
 *    directional spring roll animation) and `{modelLabel} · {providerGroup} ›`.
 *  - Tactile Apple-style discrete stepped slider with continuous magnetic-detent
 *    drag tracking, velocity-reactive liquid-glass jelly thumb deformation,
 *    rubber-band over-drag resistance, and elastic overshoot spring settle.
 *  - Optional `标准 / Fast / Flex` speed tier row for providers supporting
 *    OpenAI `service_tier`.
 *
 * Level 2 (`models`):
 *  - Inline `搜索模型…` search input filtering across model name, model ID,
 *    and provider group name.
 *  - Models organized into clean sections grouped by `ProviderProfile`,
 *    supporting 1-click cross-provider hot switching and automatic effort
 *    clamping.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  EFFORT_LABELS,
  EFFORT_PRESET_LEVELS,
  clampEffortToPreset,
  type ModelServiceTier,
} from '@babelpaper/core';
import type { ProviderProfile, SavedModelEntry } from '../../../shared/ipc';
import { useAgentStore } from '../store/agentStore';
import { useSettingsStore } from '../store/settingsStore';
import { useUiStore } from '../store/uiStore';
import {
  applySelectedModelToSettings,
  entrySupportsServiceTier,
  resolveGroupedModels,
} from '../modelCatalog';
import { IconCheck, IconChevronLeft, IconChevronRight, IconPlus, IconSearch } from './icons';

export interface ModelEffortPickerProps {
  placement?: 'up' | 'down';
  align?: 'left' | 'right';
}

interface PopoverCoords {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

const POPOVER_WIDTH = 294;
const VIEWPORT_PAD = 12;
const SLIDER_PAD = 18;

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/** Smooth monotonic magnetic pull toward discrete stops (derivative ∈ [0.655, 1.345]). */
function applyMagneticDetent(raw01: number, stopCount: number): number {
  if (stopCount <= 1) return 1;
  const intervals = stopCount - 1;
  const x = raw01 * intervals;
  const pulled = x - 0.055 * Math.sin(2 * Math.PI * x);
  return clamp01(pulled / intervals);
}

export function ModelEffortPicker({ placement = 'up', align = 'right' }: ModelEffortPickerProps) {
  const settings = useSettingsStore((s) => s.settings);
  const saveSettings = useSettingsStore((s) => s.save);
  const reasoningEffort = useAgentStore((s) => s.reasoningEffort);
  const setReasoningEffort = useAgentStore((s) => s.setReasoningEffort);

  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'effort' | 'models'>('effort');
  const [searchQuery, setSearchQuery] = useState('');
  const [coords, setCoords] = useState<PopoverCoords | null>(null);

  // Silky elastic slider physics state
  const [dragging, setDragging] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const [rubberPx, setRubberPx] = useState(0);
  const [thumbScale, setThumbScale] = useState<{ sx: number; sy: number }>({ sx: 1, sy: 1 });
  const [effortDir, setEffortDir] = useState<'up' | 'down'>('up');
  const [outgoingLabel, setOutgoingLabel] = useState<{ text: string; key: number } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const labelSeqRef = useRef(0);
  const prevLabelRef = useRef<string | null>(null);
  const outgoingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dragMetaRef = useRef<{
    startX: number;
    moved: boolean;
    lastX: number;
    lastT: number;
    settleTimer: ReturnType<typeof setTimeout> | null;
  }>({ startX: 0, moved: false, lastX: 0, lastT: 0, settleTimer: null });

  const { groups, activeGroup, active, multiGroup } = useMemo(
    () => resolveGroupedModels(settings.model),
    [settings.model],
  );

  const levels = EFFORT_PRESET_LEVELS[active.effortPreset];
  const clampedEffort = clampEffortToPreset(reasoningEffort, active.effortPreset);
  const activeIdx = clampedEffort ? Math.max(0, levels.indexOf(clampedEffort)) : 0;
  const prevIdxRef = useRef(activeIdx);
  const showSpeedTier = entrySupportsServiceTier(active);
  const activeServiceTier: ModelServiceTier = active.serviceTier ?? 'default';

  const triggerEffortLabel = clampedEffort ? EFFORT_LABELS[clampedEffort] : '标准';

  useEffect(() => {
    if (activeIdx !== prevIdxRef.current) {
      setEffortDir(activeIdx > prevIdxRef.current ? 'up' : 'down');
      prevIdxRef.current = activeIdx;
    }
  }, [activeIdx]);

  useEffect(() => {
    const prev = prevLabelRef.current;
    if (prev !== null && prev !== triggerEffortLabel && open && view === 'effort') {
      labelSeqRef.current += 1;
      setOutgoingLabel({ text: prev, key: labelSeqRef.current });
      if (outgoingTimerRef.current) clearTimeout(outgoingTimerRef.current);
      outgoingTimerRef.current = setTimeout(() => {
        setOutgoingLabel(null);
      }, 360);
    }
    prevLabelRef.current = triggerEffortLabel;
  }, [triggerEffortLabel, open, view]);

  useEffect(() => {
    if (!open || view !== 'effort') {
      setOutgoingLabel(null);
    }
  }, [open, view]);

  const filteredGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return groups;
    return groups
      .map((group) => {
        const groupMatches = group.profile.name.toLowerCase().includes(q);
        const matchingEntries = groupMatches
          ? group.entries
          : group.entries.filter(
              (entry) =>
                entry.label.toLowerCase().includes(q) || entry.modelId.toLowerCase().includes(q),
            );
        return { ...group, entries: matchingEntries };
      })
      .filter((group) => group.entries.length > 0);
  }, [groups, searchQuery]);

  const updateCoords = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(POPOVER_WIDTH, vw - VIEWPORT_PAD * 2);

    const rawLeft = align === 'right' ? rect.right - width : rect.left;
    const left = Math.max(VIEWPORT_PAD, Math.min(vw - width - VIEWPORT_PAD, rawLeft));

    const spaceAbove = Math.max(120, rect.top - VIEWPORT_PAD - 8);
    const spaceBelow = Math.max(120, vh - rect.bottom - VIEWPORT_PAD - 8);
    const desired = view === 'models' ? 350 : 220;
    const openUp =
      placement === 'up'
        ? spaceAbove >= desired || spaceAbove >= spaceBelow
        : spaceBelow < desired && spaceAbove > spaceBelow;
    const maxHeight = Math.min(400, openUp ? spaceAbove : spaceBelow);

    if (openUp) {
      setCoords({ left, bottom: Math.max(VIEWPORT_PAD, vh - rect.top + 8), width, maxHeight });
    } else {
      setCoords({ left, top: Math.max(VIEWPORT_PAD, rect.bottom + 8), width, maxHeight });
    }
  }, [align, placement, view]);

  useLayoutEffect(() => {
    if (!open) return;
    updateCoords();
  }, [open, view, updateCoords]);

  useEffect(() => {
    if (open && view === 'models') {
      const t = setTimeout(() => searchInputRef.current?.focus(), 40);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [open, view]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    const onResize = () => updateCoords();
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onResize, true);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onResize, true);
    };
  }, [open, updateCoords]);

  useEffect(() => {
    return () => {
      if (dragMetaRef.current.settleTimer) clearTimeout(dragMetaRef.current.settleTimer);
      if (outgoingTimerRef.current) clearTimeout(outgoingTimerRef.current);
    };
  }, []);

  const rawRatioFromClientX = (clientX: number): number => {
    const track = trackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    const usable = Math.max(1, rect.width - SLIDER_PAD * 2);
    return (clientX - (rect.left + SLIDER_PAD)) / usable;
  };

  const commitNearestStop = (raw01: number) => {
    if (levels.length === 0) return;
    const idx = levels.length === 1 ? 0 : Math.round(raw01 * (levels.length - 1));
    const next = levels[idx];
    if (next && next !== clampedEffort) {
      setReasoningEffort(next);
    }
  };

  const handleSliderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (levels.length === 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const now = performance.now();
    if (dragMetaRef.current.settleTimer) {
      clearTimeout(dragMetaRef.current.settleTimer);
      dragMetaRef.current.settleTimer = null;
    }
    dragMetaRef.current = {
      startX: e.clientX,
      moved: false,
      lastX: e.clientX,
      lastT: now,
      settleTimer: null,
    };
    const raw = rawRatioFromClientX(e.clientX);
    commitNearestStop(clamp01(raw));
    // Gentle press squish; do not lock dragRatio yet so a pure tap gets the full spring glide!
    setThumbScale({ sx: 1.07, sy: 0.96 });
  };

  const handleSliderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId) || levels.length === 0) return;
    const meta = dragMetaRef.current;
    const now = performance.now();
    const movedDist = Math.abs(e.clientX - meta.startX);
    if (!meta.moved && movedDist >= 3) {
      meta.moved = true;
      setDragging(true);
    }
    if (!meta.moved) return;

    const raw = rawRatioFromClientX(e.clientX);
    const clamped = clamp01(raw);

    // Rubber-band over-drag resistance beyond [0, 1]
    if (raw < 0 || raw > 1) {
      const overshoot = raw < 0 ? raw : raw - 1;
      const damped = Math.sign(overshoot) * Math.min(9, Math.pow(Math.abs(overshoot), 0.72) * 14);
      setRubberPx(damped);
    } else if (rubberPx !== 0) {
      setRubberPx(0);
    }

    // Velocity-reactive liquid-glass jelly deformation
    const dt = Math.max(8, now - meta.lastT);
    const vel = Math.abs(e.clientX - meta.lastX) / dt;
    const speed = Math.min(1, vel / 1.35);
    setThumbScale({
      sx: Number((1.08 + speed * 0.14).toFixed(3)),
      sy: Number((1.01 - speed * 0.1).toFixed(3)),
    });
    meta.lastX = e.clientX;
    meta.lastT = now;

    if (meta.settleTimer) clearTimeout(meta.settleTimer);
    meta.settleTimer = setTimeout(() => {
      if (dragMetaRef.current.moved) {
        setThumbScale({ sx: 1.06, sy: 1.02 });
      }
    }, 70);

    setDragRatio(applyMagneticDetent(clamped, levels.length));
    commitNearestStop(clamped);
  };

  const finishSliderDrag = (e?: React.PointerEvent<HTMLDivElement>) => {
    if (e && e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (dragMetaRef.current.settleTimer) {
      clearTimeout(dragMetaRef.current.settleTimer);
      dragMetaRef.current.settleTimer = null;
    }
    dragMetaRef.current.moved = false;
    setDragging(false);
    setDragRatio(null);
    setRubberPx(0);
    setThumbScale({ sx: 1, sy: 1 });
  };

  const handleSelectModel = (profile: ProviderProfile, entry: SavedModelEntry, fromConfiguredList: boolean) => {
    const nextSettings = applySelectedModelToSettings(settings, profile, entry, fromConfiguredList);
    void saveSettings(nextSettings);

    const nextClamped = clampEffortToPreset(reasoningEffort, entry.effortPreset);
    if (nextClamped && nextClamped !== reasoningEffort) {
      setReasoningEffort(nextClamped);
    }

    setSearchQuery('');
    setView('effort');
  };

  const handleSelectServiceTier = (tier: ModelServiceTier) => {
    const storedTier = tier === 'default' ? undefined : tier;
    const nextProviders = settings.model.providers?.map((p) =>
      p.id === activeGroup.profile.id
        ? {
            ...p,
            models: p.models.map((m) => (m.id === active.id ? { ...m, serviceTier: storedTier } : m)),
          }
        : p,
    );
    const nextSaved = settings.model.savedModels?.map((m) =>
      m.id === active.id ? { ...m, serviceTier: storedTier } : m,
    );
    void saveSettings({
      ...settings,
      model: {
        ...settings.model,
        serviceTier: storedTier,
        ...(nextProviders ? { providers: nextProviders } : {}),
        ...(nextSaved ? { savedModels: nextSaved } : {}),
      },
    });
  };

  const openModelSettings = () => {
    setOpen(false);
    useUiStore.getState().set({ settingsOpen: true, settingsTab: 'models' });
  };

  const settledRatio = levels.length > 1 ? activeIdx / (levels.length - 1) : 1;
  const displayRatio = dragRatio !== null ? dragRatio : settledRatio;
  const trackRubberTransform =
    rubberPx !== 0
      ? `translateX(${(rubberPx * 0.42).toFixed(2)}px) scaleX(${(1 + Math.abs(rubberPx) * 0.0045).toFixed(4)})`
      : undefined;

  return (
    <div className="mep-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`mep-trigger tactile${open ? ' open' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`${active.label}${multiGroup ? ` · ${activeGroup.profile.name}` : ''} · 推理强度：${triggerEffortLabel}`}
        onClick={() => {
          setOpen((prev) => {
            const next = !prev;
            if (next) {
              setView('effort');
              setSearchQuery('');
            }
            return next;
          });
        }}
      >
        <span className="mep-trigger-model">{active.label}</span>
        <span className="mep-trigger-effort">{triggerEffortLabel}</span>
        {activeServiceTier === 'priority' && <span className="mep-trigger-tier fast">Fast</span>}
        {activeServiceTier === 'flex' && <span className="mep-trigger-tier flex">Flex</span>}
      </button>

      {open &&
        coords &&
        createPortal(
          <div
            ref={popoverRef}
            className="mep-popover liquid-glass liquid-sheet"
            role="dialog"
            aria-label="模型与思考强度设置"
            style={{
              left: coords.left,
              width: coords.width,
              maxHeight: coords.maxHeight,
              ...(coords.top !== undefined ? { top: coords.top } : {}),
              ...(coords.bottom !== undefined ? { bottom: coords.bottom } : {}),
            }}
          >
            {view === 'effort' ? (
              <div className="mep-effort-view">
                <button
                  type="button"
                  className="mep-head-card tactile"
                  onClick={() => {
                    setSearchQuery('');
                    setView('models');
                  }}
                  title="点击按分组切换其他模型"
                >
                  <span className="mep-effort-stage">
                    {outgoingLabel && (
                      <span
                        key={`out-${outgoingLabel.key}`}
                        className={`mep-head-effort out dir-${effortDir}`}
                        aria-hidden="true"
                      >
                        {outgoingLabel.text}
                      </span>
                    )}
                    <span
                      key={`in-${labelSeqRef.current}-${triggerEffortLabel}`}
                      className={`mep-head-effort${labelSeqRef.current > 0 ? ` in dir-${effortDir}` : ''}`}
                    >
                      {triggerEffortLabel}
                    </span>
                  </span>
                  <span className="mep-head-model">
                    <span className="mep-head-model-name">{active.label}</span>
                    {multiGroup && <span className="mep-head-prov">· {activeGroup.profile.name}</span>}
                    <IconChevronRight size={13} />
                  </span>
                </button>

                {levels.length > 0 ? (
                  <div className="mep-slider-section">
                    <div
                      ref={trackRef}
                      role="slider"
                      tabIndex={0}
                      aria-label="思考深度"
                      aria-valuemin={0}
                      aria-valuemax={Math.max(0, levels.length - 1)}
                      aria-valuenow={activeIdx}
                      aria-valuetext={triggerEffortLabel}
                      className={`mep-slider${dragging ? ' dragging' : ''}`}
                      style={trackRubberTransform ? { transform: trackRubberTransform } : undefined}
                      onPointerDown={handleSliderPointerDown}
                      onPointerMove={handleSliderPointerMove}
                      onPointerUp={finishSliderDrag}
                      onPointerCancel={finishSliderDrag}
                      onKeyDown={(e) => {
                        if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
                          e.preventDefault();
                          const next = levels[Math.max(0, activeIdx - 1)];
                          if (next) setReasoningEffort(next);
                        } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
                          e.preventDefault();
                          const next = levels[Math.min(levels.length - 1, activeIdx + 1)];
                          if (next) setReasoningEffort(next);
                        } else if (e.key === 'Home') {
                          e.preventDefault();
                          if (levels[0]) setReasoningEffort(levels[0]);
                        } else if (e.key === 'End') {
                          e.preventDefault();
                          const last = levels[levels.length - 1];
                          if (last) setReasoningEffort(last);
                        }
                      }}
                    >
                      <div
                        className="mep-slider-fill"
                        style={{ width: `calc(36px + (100% - 36px) * ${displayRatio})` }}
                      />
                      <div className="mep-slider-dots" aria-hidden="true">
                        {levels.map((tier, idx) => {
                          const stopRatio = levels.length > 1 ? idx / (levels.length - 1) : 1;
                          const dist = Math.abs(displayRatio - stopRatio);
                          const isCovered = stopRatio <= displayRatio + 0.015;
                          const isUnderThumb = dist < 0.048;
                          const isNearThumb = !isUnderThumb && dist < 0.16;
                          return (
                            <span
                              key={tier}
                              className={`mep-slider-dot${isCovered ? ' filled' : ''}${isUnderThumb ? ' current' : ''}${isNearThumb ? ' near' : ''}`}
                              style={{ left: `calc(18px + (100% - 36px) * ${stopRatio})` }}
                            />
                          );
                        })}
                      </div>
                      <div
                        className="mep-slider-thumb"
                        style={{
                          left: `calc(18px + (100% - 36px) * ${displayRatio})`,
                          transform: `translate(-50%, -50%) scale(${thumbScale.sx}, ${thumbScale.sy})`,
                        }}
                      />
                    </div>

                    <div className="mep-slider-scale">
                      <span>{EFFORT_LABELS[levels[0]!]}</span>
                      <span className="mep-slider-count">{levels.length} 档可调</span>
                      <span>{EFFORT_LABELS[levels[levels.length - 1]!]}</span>
                    </div>
                  </div>
                ) : (
                  <div className="mep-no-effort">当前模型为标准直连模式，不包含可调思考档位。</div>
                )}

                {showSpeedTier && (
                  <div className="mep-tier-row">
                    <span className="mep-tier-label">速度档位</span>
                    <div className="mep-tier-pills">
                      {(
                        [
                          ['default', '标准'],
                          ['priority', 'Fast'],
                          ['flex', 'Flex'],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          className={`mep-tier-btn tactile${activeServiceTier === id ? ' on' : ''}`}
                          onClick={() => handleSelectServiceTier(id)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="mep-models-view">
                <div className="mep-search-bar">
                  <button
                    type="button"
                    className="mep-back-btn tactile"
                    aria-label="返回思考深度设置"
                    onClick={() => setView('effort')}
                  >
                    <IconChevronLeft size={14} />
                  </button>
                  <span className="mep-search-icon" aria-hidden="true">
                    <IconSearch size={13} />
                  </span>
                  <input
                    ref={searchInputRef}
                    className="mep-search-input"
                    placeholder="搜索模型或分组…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    spellCheck={false}
                  />
                </div>

                <div className="mep-model-list" role="listbox" aria-label="按提供商分组的可用模型">
                  {filteredGroups.length === 0 ? (
                    <div className="mep-empty-search">未找到匹配的模型</div>
                  ) : (
                    filteredGroups.map((group) => (
                      <div key={group.profile.id} className="mep-group">
                        <div className="mep-group-title">{group.profile.name}</div>
                        {group.entries.map((entry) => {
                          const isSelected =
                            group.profile.id === activeGroup.profile.id && entry.id === active.id;
                          const stopCount = EFFORT_PRESET_LEVELS[entry.effortPreset].length;
                          return (
                            <button
                              key={`${group.profile.id}:${entry.id}`}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              className={`mep-model-row tactile${isSelected ? ' on' : ''}`}
                              onClick={() => handleSelectModel(group.profile, entry, group.fromConfiguredList)}
                            >
                              <span className="mep-model-row-main">
                                <span className="mep-model-row-label">{entry.label}</span>
                                <span className="mep-model-row-sub">
                                  {stopCount > 0 ? `${stopCount} 档思考` : '标准'}
                                  {entry.serviceTier === 'priority'
                                    ? ' · Fast'
                                    : entry.serviceTier === 'flex'
                                      ? ' · Flex'
                                      : ''}
                                </span>
                              </span>
                              {isSelected && (
                                <span className="mep-model-check">
                                  <IconCheck size={14} />
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    ))
                  )}
                </div>

                <div className="mep-list-foot">
                  <button type="button" className="mep-manage-btn tactile" onClick={openModelSettings}>
                    <IconPlus size={12} />
                    <span>添加或管理模型提供商…</span>
                  </button>
                </div>
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
