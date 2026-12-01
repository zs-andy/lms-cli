/**
 * Reserved contributor contract for Blackboard Learn Ultra binary attachment uploads.
 *
 * Background:
 * `vendor/blackboard/src/client/index.ts` (`writeAttempt`) currently sends an empty
 * `studentSubmissionFiles` array because the Learn Ultra file upload / presigned
 * content-collection exchange has not yet been verified against a live HAR capture.
 *
 * Contributors adding Blackboard file attachment uploads should:
 * 1. Capture a sanitized Learn Ultra upload flow (never commit cookies, student IDs,
 *    or course payloads).
 * 2. Implement the upload adapter against `BlackboardAttachmentUploadAdapter` below,
 *    preserving strict same-origin / XSRF protection and zero credential leakage on
 *    off-origin storage PUT/POST hops.
 * 3. Register `bb_upload_attachment` in `src/platforms/blackboard/index.ts` (`writeTools`,
 *    `tier: 'draft'`, `category: 'upload'`, `reversible: true`).
 */
export interface BlackboardAttachmentUploadInput {
  courseId: string;
  columnId: string;
  attemptId?: string;
  file_path: string;
  filename?: string;
}

export interface BlackboardAttachmentUploadResult {
  fileId: string;
  filename: string;
  bytes: number;
  sha256: string;
  attemptId?: string;
  uploadedAt: string;
}

export interface BlackboardAttachmentUploadAdapter {
  uploadAttachment(input: BlackboardAttachmentUploadInput): Promise<BlackboardAttachmentUploadResult>;
}
