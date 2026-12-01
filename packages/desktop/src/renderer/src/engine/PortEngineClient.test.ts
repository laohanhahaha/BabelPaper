import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type CommandEnvelope, type DocumentSnapshot, type EngineEvent, type EngineMessage } from '@babelpaper/core';
import { PortEngineClient } from './PortEngineClient';

function setup() {
  let snapshot: DocumentSnapshot = { seq: 10, doc: { docId: 'd', title: 'Paper', pageCount: 1, sourceLang: 'en', targetLang: 'zh' },
    pages: [{ index: 0, width: 600, height: 800 }], pageBlocks: [[]], analyzed: true, outline: [], references: [],
    translations: Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`b${i}`, { state: 'committed', revisionId: 'r', activeRevisionId: 'r', segments: [] }])),
    usage: { inputTokens: 0, outputTokens: 0 }, annotations: [], glossary: [], targetLayouts: [], pageQualities: [null] };
  const commands: CommandEnvelope['command'][] = [];
  const events: EngineEvent[] = [];
  const send = (message: EngineMessage) => port.onmessage?.({ data: message } as MessageEvent<EngineMessage>);
  const event = (seq: number, state: 'pending' | 'translating') => send({ kind: 'event', envelope: { protocolVersion: PROTOCOL_VERSION,
    docId: 'd', seq, emittedAt: new Date().toISOString(), event: { type: 'blockState', docId: 'd', nodeId: 'b0', state } } });
  const port = {
    onmessage: null as ((event: MessageEvent<EngineMessage>) => void) | null,
    start() {}, close() {},
    postMessage(envelope: CommandEnvelope) {
      commands.push(envelope.command);
      queueMicrotask(() => {
        const command = envelope.command;
        if (command.type === 'unsubscribe') event(20, 'translating');
        const value = command.type === 'openDocument' ? { type: 'opened' as const, doc: snapshot.doc }
          : command.type === 'getSnapshot' ? { type: 'snapshot' as const, snapshot } : { type: 'ok' as const };
        send({ kind: 'result', result: { protocolVersion: PROTOCOL_VERSION, requestId: envelope.requestId, ok: true, value } });
      });
    },
  };
  const client = new PortEngineClient({ connect: async () => ({ port: port as unknown as MessagePort, simulated: true }), onRestart: () => {} });
  client.subscribe((e) => events.push(e));
  return { client, commands, events, event, setSnapshot: (seq: number) => { snapshot = { ...snapshot, seq }; } };
}

describe('port checkpoints', () => {
  it('restores a large document with one checkpoint instead of thousands of events', async () => {
    const ctx = setup();
    await ctx.client.openDocument({ path: 'paper.pdf', data: new Uint8Array([1]) });
    expect(ctx.events.map((e) => e.type)).toEqual(['snapshotRestored', 'annotationsLoaded', 'glossaryUpdated']);
    expect(ctx.commands.at(-1)).toEqual({ type: 'subscribe', docId: 'd', afterSeq: 10 });
    ctx.event(11, 'translating'); ctx.event(11, 'translating');
    expect(ctx.events.filter((e) => e.type === 'blockState')).toHaveLength(1);
  });
  it('suppresses a lagging stream, restores state and resumes after its sequence', async () => {
    const ctx = setup();
    await ctx.client.openDocument({ path: 'paper.pdf', data: new Uint8Array([1]) });
    ctx.events.length = 0; ctx.setSnapshot(21);
    await ctx.client.refreshSnapshot();
    expect(ctx.events.map((e) => e.type)).toEqual(['snapshotRestored', 'annotationsLoaded', 'glossaryUpdated']);
    expect(ctx.commands.at(-1)).toEqual({ type: 'subscribe', docId: 'd', afterSeq: 21 });
    ctx.event(22, 'translating');
    expect(ctx.events.at(-1)?.type).toBe('blockState');
  });
});
