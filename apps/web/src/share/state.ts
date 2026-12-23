/** Whether the share page needs to ask the server about this link. The key is not needed for that. */
export const shouldFetchMetadata = (fragment: string | null) => fragment !== null;

/**
 * The error the share page shows. A server answer (revoked, expired, not found) wins; without one,
 * a link with no usable key shows the missing-key error. Before hydration (fragment null) nothing is shown.
 */
export function shareDisplayError(
  error: string | null,
  errorCode: string,
  fileKey: string | null,
  fragment: string | null,
): { message: string | null; code: string } {
  const missingKey = !fileKey && fragment !== null;
  return {
    message: error ?? (missingKey ? 'This link is missing a valid decryption key.' : null),
    code: errorCode || (missingKey ? 'missing-key' : ''),
  };
}
