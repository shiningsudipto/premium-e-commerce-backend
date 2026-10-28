// Stable error codes (spec §3.3). Clients branch on `code`, never on `message`.
export const errorCodes = {
  VALIDATION_FAILED: 400,
  BAD_REQUEST: 400,
  UNAUTHENTICATED: 401,
  INVALID_CREDENTIALS: 401,
  TOKEN_EXPIRED: 401,
  MFA_REQUIRED: 401,
  MFA_INVALID_CODE: 401,
  FORBIDDEN: 403,
  ACCOUNT_DISABLED: 403,
  NOT_FOUND: 404,
  FEATURE_DISABLED: 404,
  CONFLICT: 409,
  VERSION_CONFLICT: 409,
  ALREADY_EXISTS: 409,
  IDEMPOTENCY_IN_PROGRESS: 409,
  IDEMPOTENCY_KEY_REUSED: 422,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  INVALID_STATE_TRANSITION: 409,
  INSUFFICIENT_STOCK: 409,
  CART_NOT_ACTIVE: 409,
  CART_EMPTY: 422,
  CART_INVALID: 422,
  PRICE_NOT_AVAILABLE: 422,
  SHIPPING_UNAVAILABLE: 422,
  GUEST_CHECKOUT_DISABLED: 403,
  PAYMENT_PROVIDER_UNAVAILABLE: 422,
  PAYMENT_FAILED: 422,
  REFUND_EXCEEDS_CAPTURED: 422,
  FULFILLMENT_EXCEEDS_REMAINING: 422,
  ROLE_AUDIENCE_MISMATCH: 422,
  LAST_OWNER: 422,
  CUSTOM_FIELDS_INVALID: 422,
  STORAGE_NOT_CONFIGURED: 503,
  WEBHOOK_SIGNATURE_INVALID: 401,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
} as const;

export type ErrorCode = keyof typeof errorCodes;

export class DomainError extends Error {
  readonly status: number;

  constructor(
    readonly code: ErrorCode,
    message?: string,
    readonly details?: unknown,
  ) {
    super(message ?? code);
    this.status = errorCodes[code];
  }
}

export const notFound = (entity: string) => new DomainError("NOT_FOUND", `${entity} not found`);
