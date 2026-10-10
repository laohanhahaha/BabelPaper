import { memo } from 'react';
import type { NodeId } from '@babelpaper/core';
import { useAnnotationStore } from '../../store/annotationStore';
import { useUiStore } from '../../store/uiStore';

/**
 * Decorations shared by blocks on both panes: the navigation flash and
 * margin markers for notes anchored to the block.
 */
export const BlockChrome = memo(function BlockChrome({ nodeId }: { nodeId: NodeId }) {
  const flash = useUiStore((s) => (s.flash?.nodeId === nodeId ? s.flash.nonce : null));
  const notes = useAnnotationStore((s) => s.annotations.filter((a) => a.nodeId === nodeId && a.note).length);
  return (
    <>
      {flash !== null && <div key={flash} className="block-flash" />}
      {notes > 0 && (
        <button
          className="note-marker"
          title={`${notes} 条批注`}
          onClick={(e) => {
            e.stopPropagation();
            const first = useAnnotationStore.getState().annotations.find((a) => a.nodeId === nodeId && a.note);
            if (first) useAnnotationStore.getState().setEditing(first.id);
            useUiStore.getState().set({ rightOpen: true, rightTab: 'annotations' });
          }}
        >
          {notes}
        </button>
      )}
    </>
  );
});
