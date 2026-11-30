// Public API error messages, shared with the response handlers and contract tests.
export const apiErrorText = {
  expiredSummaryClaim: 'The summary job is no longer assigned to this worker.',
  endpointNotFound: 'API endpoint not found.',
  internal: 'An unexpected server error occurred.',
  tooLarge: 'The request body exceeds the allowed size.',
  unsupportedMedia: 'Use a supported JSON content type and encoding.',
  inboxUnavailable: 'The inbox is temporarily unavailable.',
  receivingUnavailable: 'Incoming email receiving is not configured.',
  invalidDelivery: 'The webhook delivery metadata is invalid.',
  invalidSignature: 'The webhook signature or timestamp is invalid.',
  deliveryUnavailable: 'The email delivery could not be saved. Please retry.',
  accountNotFound: 'Account not found.',
  accountConflict: 'This change would remove the last administrator or delete your own account.',
};
