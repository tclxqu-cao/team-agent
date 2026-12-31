import { useEffect, useRef, useState } from "react";
import {
  NEW_SESSION_DRAFT_ID,
  clearSessionDraft,
  readSessionDraft,
  resolveSessionDraftAction,
  writeSessionDraft,
} from "../sessions/session-draft";
import { IndexedDbSessionImageDraftRepository, SessionImageDraftCoordinator } from "../sessions/session-image-draft";
import { findOccupiedRecovery, type OccupiedRecoveryRegistry } from "../sessions/occupied-session-fork";

/** Keep text and images scoped to the draft that owns them, including during native retries. */
export function useComposerDraft(
  composerDraftId: string | null,
  occupiedRecoveriesRef: React.MutableRefObject<OccupiedRecoveryRegistry>,
) {
  const [input, setInput] = useState("");

  /** Base64 data URLs of images to send with the next message */
  const [pendingImages, setPendingImages] = useState<string[]>([]);

  const draftOwnerRef = useRef<string | null>(null);
  const createdSessionDraftRef = useRef<string | null>(null);
  const composerDraftRef = useRef({ text: input, images: pendingImages });
  composerDraftRef.current = { text: input, images: pendingImages };
  const preserveNativeDraftRef = useRef(false);
  const preserveNativeImageDraftSessionRef = useRef<string | null>(null);
  const imageDraftRestoringSessionRef = useRef<string | null>(null);
  const imageDraftCoordinatorRef = useRef<SessionImageDraftCoordinator | null>(null);
  if (!imageDraftCoordinatorRef.current) {
    imageDraftCoordinatorRef.current = new SessionImageDraftCoordinator(
      new IndexedDbSessionImageDraftRepository(),
    );
  }
  const imageDraftCoordinator = imageDraftCoordinatorRef.current;

  useEffect(() => {
    const previousOwner = draftOwnerRef.current;
    const action = resolveSessionDraftAction(previousOwner, composerDraftId, input);
    draftOwnerRef.current = action.ownerSessionId;
    if (action.type === "inactive") {
      if (previousOwner) {
        imageDraftRestoringSessionRef.current = null;
        void imageDraftCoordinator.restore(null);
        setPendingImages([]);
      }
      return;
    }
    if (action.type === "restore") {
      if (createdSessionDraftRef.current === action.ownerSessionId) {
        createdSessionDraftRef.current = null;
        // The composer stayed editable while creation was pending. Its current
        // draft belongs to the new session, rather than an empty stored draft.
        writeSessionDraft(action.ownerSessionId, input);
        if (previousOwner === NEW_SESSION_DRAFT_ID) {
          clearSessionDraft(previousOwner);
          void imageDraftCoordinator.clear(previousOwner);
        }
        imageDraftRestoringSessionRef.current = null;
        void imageDraftCoordinator.adopt(action.ownerSessionId, composerDraftRef.current.images);
        return;
      }
      createdSessionDraftRef.current = null;
      const nativeDraftOwner = action.ownerSessionId.startsWith("runtime:");
      const recovery = nativeDraftOwner
        ? findOccupiedRecovery(occupiedRecoveriesRef.current, action.ownerSessionId)
        : undefined;
      setInput(recovery?.payload.content ?? readSessionDraft(action.ownerSessionId));
      setPendingImages([]);
      imageDraftRestoringSessionRef.current = action.ownerSessionId;
      void imageDraftCoordinator.restore(action.ownerSessionId).then((restored) => {
        if (!restored || draftOwnerRef.current !== restored.sessionId) return;
        if (imageDraftRestoringSessionRef.current === restored.sessionId) {
          imageDraftRestoringSessionRef.current = null;
        }
        const images = recovery?.payload.images ?? restored.images;
        setPendingImages(images);
        if (recovery) void imageDraftCoordinator.save(restored.sessionId, images);
      });
      return;
    }
    if (preserveNativeDraftRef.current && input === "") {
      preserveNativeDraftRef.current = false;
      return;
    }
    writeSessionDraft(action.ownerSessionId, action.value);
  }, [composerDraftId, imageDraftCoordinator, input]);

  useEffect(() => {
    if (!composerDraftId || draftOwnerRef.current !== composerDraftId) return;
    if (imageDraftRestoringSessionRef.current === composerDraftId) return;
    if (
      preserveNativeImageDraftSessionRef.current === composerDraftId
      && pendingImages.length === 0
    ) {
      preserveNativeImageDraftSessionRef.current = null;
      return;
    }
    void imageDraftCoordinator.saveSelected(composerDraftId, pendingImages);
  }, [composerDraftId, imageDraftCoordinator, pendingImages]);

  return {
    input, pendingImages, composerDraftRef, setInput, setPendingImages, imageDraftCoordinator,
    preserveNativeImageDraftSessionRef, draftOwnerRef, createdSessionDraftRef,
    preserveNativeDraftRef,
  };
}
