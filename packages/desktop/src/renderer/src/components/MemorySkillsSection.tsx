/**
 * Settings section for the 3-Layer SQLite Memory Engine & Progressive Disclosure
 * Skills Registry.
 *
 * Uses BabelPaper's Liquid Crystal `GlassSelect` and clean two-section layout:
 * 1. Three-layer Memory browser (Profile / Episodic / Current Document) with
 *    FTS5 search, inline create, pin/unpin, delete, and behavior habit stats.
 * 2. Progressive Disclosure Skills catalog with enable/disable toggles, SOP
 *    inspection, and custom `SKILL.md` authoring saved to `<libraryRoot>/skills/`.
 */

import { useCallback, useEffect, useState } from 'react';
import type { MemoryLayer, MemoryRecord, SkillCategory, SkillDefinition } from '@babelpaper/engine';
import {
  deleteAgentMemory,
  deleteCustomAgentSkill,
  listAgentMemories,
  listAgentSkills,
  saveAgentMemory,
  saveCustomAgentSkill,
  setAgentSkillEnabled,
  updateAgentMemory,
  type AgentBehaviorStat,
} from '../platform';
import { useAgentStore } from '../store/agentStore';
import { useDocumentStore } from '../store/documentStore';
import { GlassSelect, type GlassSelectOption } from './GlassSelect';
import { IconCheck, IconChevronDown, IconChevronRight, IconPlus, IconSparkle, IconTrash } from './icons';

const LAYER_LABELS: Record<MemoryLayer, string> = {
  profile: '用户画像 (L1)',
  episodic: '跨文档情景 (L2)',
  document: '当前文档 (L3)',
};

const LAYER_OPTIONS: GlassSelectOption<MemoryLayer>[] = [
  { value: 'profile', label: '用户画像与习惯（L1 · 全局）', desc: '研究背景、讲解偏好、翻译风格，所有文档自动生效' },
  { value: 'episodic', label: '跨文档情景记忆（L2 · 全局）', desc: '过往论文洞察、方法对比结论，按问题语义自动召回' },
  { value: 'document', label: '当前文档工作记忆（L3 · 单文档）', desc: '绑定当前 PDF 的关键结论与待验证问题' },
];

const SKILL_CATEGORY_OPTIONS: GlassSelectOption<SkillCategory>[] = [
  { value: 'reading', label: '精读与导读' },
  { value: 'presentation', label: '演示与 PPT' },
  { value: 'research', label: '审稿与综述' },
  { value: 'hardware', label: '芯片与硬件' },
  { value: 'writing', label: '写作与笔记' },
  { value: 'custom', label: '自定义技能' },
];

const PROFILE_PRESETS: Array<{ memKey: string; label: string; content: string; category: string }> = [
  {
    memKey: 'explanation_style',
    label: '先直觉后公式',
    content: '讲解复杂概念时先给通俗直觉和流程图，再拆解核心数学公式，保留关键英文专业术语。',
    category: 'preference',
  },
  {
    memKey: 'reading_focus',
    label: '优先关注架构与消融',
    content: '阅读顶会论文时优先关注问题痛点、Figure 1 整体架构、主实验表对比与消融实验结论。',
    category: 'habit',
  },
  {
    memKey: 'hardware_style',
    label: '硬件工程零模糊',
    content: '分析芯片手册时必须给出精确十六进制基地址、偏移量、位域范围 [hi:lo] 和复位值，不翻译寄存器名。',
    category: 'preference',
  },
];

export function MemorySkillsSection() {
  const doc = useDocumentStore((s) => s.doc);
  const memoryRefreshToken = useAgentStore((s) => s.memoryRefreshToken);
  const loadStoreSkills = useAgentStore((s) => s.loadSkills);

  // Memory state
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [behaviorStats, setBehaviorStats] = useState<AgentBehaviorStat[]>([]);
  const [layerFilter, setLayerFilter] = useState<'all' | MemoryLayer>('all');
  const [memQuery, setMemQuery] = useState('');
  const [loadingMem, setLoadingMem] = useState(false);
  const [addingMem, setAddingMem] = useState(false);
  const [newLayer, setNewLayer] = useState<MemoryLayer>('profile');
  const [newKey, setNewKey] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newTags, setNewTags] = useState('');
  const [memError, setMemError] = useState<string | null>(null);

  // Skills state
  const [skills, setSkills] = useState<SkillDefinition[]>([]);
  const [expandedSkillId, setExpandedSkillId] = useState<string | null>(null);
  const [addingSkill, setAddingSkill] = useState(false);
  const [skName, setSkName] = useState('');
  const [skSlash, setSkSlash] = useState('');
  const [skCat, setSkCat] = useState<SkillCategory>('custom');
  const [skDesc, setSkDesc] = useState('');
  const [skBody, setSkBody] = useState('');
  const [skillError, setSkillError] = useState<string | null>(null);
  const [savedSkillMsg, setSavedSkillMsg] = useState<string | null>(null);

  const fetchMemories = useCallback(async () => {
    setLoadingMem(true);
    try {
      const res = await listAgentMemories({
        docId: doc?.docId,
        layer: layerFilter === 'all' ? undefined : layerFilter,
        q: memQuery.trim() || undefined,
        includeGlobal: layerFilter !== 'document',
      });
      setMemories(res.memories);
      setBehaviorStats(res.behaviorStats);
    } finally {
      setLoadingMem(false);
    }
  }, [doc?.docId, layerFilter, memQuery]);

  const fetchSkills = useCallback(async () => {
    const list = await listAgentSkills();
    setSkills(list);
  }, []);

  useEffect(() => {
    void fetchMemories();
  }, [fetchMemories, memoryRefreshToken]);

  useEffect(() => {
    void fetchSkills();
  }, [fetchSkills]);

  const handleAddMemory = async () => {
    setMemError(null);
    if (!newContent.trim()) {
      setMemError('请填写记忆内容');
      return;
    }
    if (newLayer === 'document' && !doc?.docId) {
      setMemError('当前未打开文档，无法添加文档级工作记忆（可改选“用户画像”或“跨文档情景”）');
      return;
    }
    try {
      await saveAgentMemory({
        layer: newLayer,
        scope: newLayer === 'document' ? 'document' : 'global',
        docId: newLayer === 'profile' ? null : (doc?.docId ?? null),
        memKey: newKey.trim() || undefined,
        category: newLayer === 'profile' ? 'preference' : 'insight',
        content: newContent.trim(),
        tags: newTags
          .split(/[,，\s]+/)
          .map((t) => t.trim())
          .filter(Boolean),
        pinned: newLayer === 'profile',
        source: 'user',
      });
      setNewContent('');
      setNewKey('');
      setNewTags('');
      setAddingMem(false);
      await fetchMemories();
    } catch (err) {
      setMemError(err instanceof Error ? err.message : String(err));
    }
  };

  const applyPreset = async (preset: (typeof PROFILE_PRESETS)[number]) => {
    setMemError(null);
    try {
      await saveAgentMemory({
        layer: 'profile',
        scope: 'global',
        memKey: preset.memKey,
        category: preset.category,
        content: preset.content,
        pinned: true,
        source: 'user',
      });
      await fetchMemories();
    } catch (err) {
      setMemError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveSkill = async () => {
    setSkillError(null);
    if (!skName.trim() || !skDesc.trim() || !skBody.trim()) {
      setSkillError('技能名称、简介与执行 SOP 均为必填项');
      return;
    }
    try {
      const next = await saveCustomAgentSkill({
        name: skName.trim(),
        slashCommand: skSlash.trim() || undefined,
        category: skCat,
        description: skDesc.trim(),
        instructions: skBody.trim(),
        enabled: true,
      });
      setSkills(next);
      void loadStoreSkills();
      setSkName('');
      setSkSlash('');
      setSkDesc('');
      setSkBody('');
      setAddingSkill(false);
      setSavedSkillMsg('自定义技能已保存为 Markdown 文件并生效');
      setTimeout(() => setSavedSkillMsg(null), 2400);
    } catch (err) {
      setSkillError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section className="st-pane">
      <header className="st-header">
        <h2>记忆与技能</h2>
        <p>
          基于 SQLite + FTS5 的三层长期记忆（用户画像 / 跨文档情景 / 当前文档工作记忆）与渐进式披露技能库（Progressive
          Disclosure Skills）。
        </p>
      </header>

      {/* -------------------------------------------------- Section 1: 3-Layer Memory */}
      <div className="st-block">
        <div className="st-block-head-row">
          <div className="st-block-title">三层长期记忆（Memory Engine）</div>
          <button
            type="button"
            className="btn small"
            onClick={() => {
              setAddingMem((v) => !v);
              setMemError(null);
            }}
          >
            <IconPlus size={12} /> {addingMem ? '收起' : '新增记忆'}
          </button>
        </div>

        <div className="st-group ms-card">
          <div className="ms-filter-bar">
            <div className="ms-filter-pills" role="tablist">
              {(['all', 'profile', 'episodic', 'document'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={layerFilter === k}
                  className={`ms-pill${layerFilter === k ? ' on' : ''}`}
                  onClick={() => setLayerFilter(k)}
                >
                  {k === 'all' ? '全部' : LAYER_LABELS[k]}
                </button>
              ))}
            </div>
            <input
              type="search"
              className="st-input ms-search"
              placeholder="FTS5 语义/关键词检索记忆…"
              value={memQuery}
              onChange={(e) => setMemQuery(e.target.value)}
            />
          </div>

          <div className="ms-preset-row">
            <span className="muted small">快捷写入画像：</span>
            {PROFILE_PRESETS.map((p) => (
              <button
                key={p.memKey}
                type="button"
                className="ms-preset-chip"
                title={p.content}
                onClick={() => void applyPreset(p)}
              >
                + {p.label}
              </button>
            ))}
          </div>

          {addingMem && (
            <div className="ms-form">
              <div className="ms-form-grid">
                <div className="ms-field">
                  <label>记忆层级</label>
                  <GlassSelect
                    value={newLayer}
                    options={LAYER_OPTIONS}
                    onChange={(v) => setNewLayer(v)}
                    ariaLabel="记忆层级"
                  />
                </div>
                <div className="ms-field">
                  <label>槽位键 memKey（可选，用于覆盖更新）</label>
                  <input
                    className="st-input"
                    placeholder="如 explanation_style / research_field"
                    value={newKey}
                    onChange={(e) => setNewKey(e.target.value)}
                  />
                </div>
              </div>
              <div className="ms-field">
                <label>记忆内容</label>
                <textarea
                  className="st-textarea"
                  rows={2}
                  placeholder="例如：我是嵌入式驱动工程师，讲解寄存器时优先给出位域表和 C 语言初始化步骤。"
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                />
              </div>
              <div className="ms-form-foot">
                <input
                  className="st-input"
                  placeholder="标签（逗号分隔，如：风格, 嵌入式）"
                  value={newTags}
                  onChange={(e) => setNewTags(e.target.value)}
                />
                <button type="button" className="btn primary" onClick={() => void handleAddMemory()}>
                  保存记忆
                </button>
              </div>
              {memError && <p className="ms-error">{memError}</p>}
            </div>
          )}

          {loadingMem ? (
            <p className="muted small ms-empty">正在读取记忆索引…</p>
          ) : memories.length === 0 ? (
            <p className="muted small ms-empty">
              暂无匹配记忆。你可以点击上方快捷芯片写入偏好，或在对话中直接告诉 Agent「记住我喜欢先看架构图再看公式」。
            </p>
          ) : (
            <ul className="ms-list">
              {memories.map((m) => (
                <li key={m.id} className={`ms-item${m.pinned ? ' pinned' : ''}`}>
                  <div className="ms-item-head">
                    <span className={`ms-layer-tag layer-${m.layer}`}>{LAYER_LABELS[m.layer]}</span>
                    {m.memKey && <code className="ms-key">{m.memKey}</code>}
                    <span className="ms-meta">
                      {m.source === 'user' ? '手动' : 'Agent'} · 召回 {m.accessCount} 次
                    </span>
                    <div className="ms-item-actions">
                      <button
                        type="button"
                        className={`ms-pin-btn${m.pinned ? ' on' : ''}`}
                        title={m.pinned ? '取消置顶' : '置顶优先召回'}
                        onClick={async () => {
                          await updateAgentMemory(m.id, { pinned: !m.pinned });
                          await fetchMemories();
                        }}
                      >
                        {m.pinned ? '已置顶' : '置顶'}
                      </button>
                      <button
                        type="button"
                        className="icon-btn tiny"
                        title="删除该记忆"
                        onClick={async () => {
                          await deleteAgentMemory(m.id);
                          await fetchMemories();
                        }}
                      >
                        <IconTrash size={13} />
                      </button>
                    </div>
                  </div>
                  <p className="ms-item-body">{m.content}</p>
                  {m.tags.length > 0 && (
                    <div className="ms-tags">
                      {m.tags.map((t) => (
                        <span key={t} className="ms-tag">
                          #{t}
                        </span>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}

          {behaviorStats.length > 0 && (
            <div className="ms-behavior-strip">
              <span className="muted small">已观测习惯统计：</span>
              {behaviorStats.slice(0, 6).map((b) => (
                <span key={b.metricKey} className="ms-stat-chip" title={b.lastValue ?? b.metricKey}>
                  {b.metricKey.replace(/^skill:/, '技能 ').replace(/^agent:turns$/, '对话轮次')} × {b.count}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* -------------------------------------------------- Section 2: Progressive Disclosure Skills */}
      <div className="st-block">
        <div className="st-block-head-row">
          <div className="st-block-title">领域技能库（Progressive Disclosure Skills）</div>
          <button
            type="button"
            className="btn small"
            onClick={() => {
              setAddingSkill((v) => !v);
              setSkillError(null);
            }}
          >
            <IconPlus size={12} /> {addingSkill ? '收起' : '新建自定义技能'}
          </button>
        </div>

        <div className="st-group ms-card">
          <p className="muted small ms-skill-hint">
            <IconSparkle size={12} /> Tier 0 仅向模型暴露轻量化目录索引（~220 tokens），不膨胀上下文；仅当输入{' '}
            <code>/指令</code>、在输入框选中技能，或 Agent 按需调用 <code>load_skill</code> 时才载入完整 SOP。
          </p>

          {savedSkillMsg && (
            <div className="ms-toast">
              <IconCheck size={13} /> {savedSkillMsg}
            </div>
          )}

          {addingSkill && (
            <div className="ms-form">
              <div className="ms-form-grid">
                <div className="ms-field">
                  <label>技能名称</label>
                  <input
                    className="st-input"
                    placeholder="如：实验复现清单提取"
                    value={skName}
                    onChange={(e) => setSkName(e.target.value)}
                  />
                </div>
                <div className="ms-field">
                  <label>触发指令（/slash）</label>
                  <input
                    className="st-input"
                    placeholder="/repro-check"
                    value={skSlash}
                    onChange={(e) => setSkSlash(e.target.value)}
                  />
                </div>
              </div>
              <div className="ms-form-grid">
                <div className="ms-field">
                  <label>分类</label>
                  <GlassSelect
                    value={skCat}
                    options={SKILL_CATEGORY_OPTIONS}
                    onChange={(v) => setSkCat(v)}
                    ariaLabel="技能分类"
                  />
                </div>
                <div className="ms-field">
                  <label>一句话简介（放入 Tier 0 索引）</label>
                  <input
                    className="st-input"
                    placeholder="提取数据集、超参数、GPU 成本与开源依赖并生成核查表"
                    value={skDesc}
                    onChange={(e) => setSkDesc(e.target.value)}
                  />
                </div>
              </div>
              <div className="ms-field">
                <label>完整执行 SOP（Markdown，按需加载至 Tier 1）</label>
                <textarea
                  className="st-textarea"
                  rows={5}
                  placeholder={'# 执行步骤\n1. 用 search_document 定位实验设置与超参数页...\n2. 用 create_artifact 输出结构化复现清单...'}
                  value={skBody}
                  onChange={(e) => setSkBody(e.target.value)}
                />
              </div>
              <div className="ms-form-foot right">
                <button type="button" className="btn primary" onClick={() => void handleSaveSkill()}>
                  保存为 Markdown 技能
                </button>
              </div>
              {skillError && <p className="ms-error">{skillError}</p>}
            </div>
          )}

          <ul className="ms-skill-list">
            {skills.map((sk) => {
              const expanded = expandedSkillId === sk.id;
              return (
                <li key={sk.id} className={`ms-skill-item${sk.enabled ? '' : ' disabled'}`}>
                  <div className="ms-skill-row">
                    <button
                      type="button"
                      className="ms-skill-expand"
                      onClick={() => setExpandedSkillId(expanded ? null : sk.id)}
                    >
                      {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                      <code className="ms-slash">{sk.slashCommand}</code>
                      <strong>{sk.name}</strong>
                      <span className="ms-skill-origin">{sk.builtIn ? '内置' : '自定义 .md'}</span>
                    </button>
                    <div className="ms-skill-controls">
                      <label className="ms-switch" title={sk.enabled ? '点击禁用此技能' : '点击启用此技能'}>
                        <input
                          type="checkbox"
                          checked={sk.enabled}
                          onChange={async (e) => {
                            const next = await setAgentSkillEnabled(sk.id, e.target.checked);
                            setSkills(next);
                            void loadStoreSkills();
                          }}
                        />
                        <span>{sk.enabled ? '启用' : '停用'}</span>
                      </label>
                      {!sk.builtIn && (
                        <button
                          type="button"
                          className="icon-btn tiny"
                          title="删除此自定义技能"
                          onClick={async () => {
                            const next = await deleteCustomAgentSkill(sk.id);
                            setSkills(next);
                            void loadStoreSkills();
                          }}
                        >
                          <IconTrash size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="ms-skill-desc">{sk.description}</p>
                  {expanded && (
                    <pre className="ms-skill-sop">{sk.instructions}</pre>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </section>
  );
}
