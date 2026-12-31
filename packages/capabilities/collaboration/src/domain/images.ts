import { CollaborationError, type CollaborationDiscussionState } from "./types.js";

import { validateImages } from "./image-validation.js";
export { COLLABORATION_IMAGE_LIMIT, COLLABORATION_IMAGE_MAX_BYTES } from "./image-validation.js";

export function validateCollaborationImages(images: unknown): asserts images is string[] | undefined {
  validateImages(images, CollaborationError);
}

/** Retain the latest visual context for follow-up planning and newly created workers. */
export function collaborationImages(state: CollaborationDiscussionState): string[] | undefined {
  for (let index = state.messages.length - 1; index >= 0; index--) {
    const message = state.messages[index];
    if (message.kind === "user" && message.images?.length) return message.images;
  }
}
