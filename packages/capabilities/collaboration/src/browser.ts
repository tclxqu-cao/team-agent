import { validateImages } from "./domain/image-validation.js";
export type { CollaborationCommand, CollaborationDiscussionMode, CollaborationDiscussionState, CollaborationDiscussionSummary, CollaborationMessage } from "./domain/types.js";

export function validateCollaborationImages(images: unknown): asserts images is string[] | undefined {
  validateImages(images, Error);
}
