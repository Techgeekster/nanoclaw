// Error vocabulary for the broker. Messages are fixed, one sentence, and never
// carry credentials, raw UDM bodies or stack traces.

export const ERROR_MESSAGES = Object.freeze({
  bad_request: 'The request was not a valid broker request.',
  unknown_action: 'That action is not offered; the broker only does status, audit and quarantine.',
  caller_not_allowed: 'This caller is not allowed to use that action.',
  invalid_mac: 'The MAC address is not a valid unicast address.',
  invalid_args: 'The request arguments are not valid for this action.',
  never_touch: 'That device is on the never-touch list, so the broker will not quarantine it.',
  unknown_device: 'That MAC address is not a currently known client on the UDM.',
  rate_limited: 'The broker has reached its write rate limit, so try again later or ask the owner.',
  object_cap_reached: 'The broker has reached its cap on quarantine objects, so ask the owner to review existing ones.',
  config_error: 'The broker configuration does not allow this request right now.',
  udm_unreachable: 'The UDM did not answer in time or the connection failed.',
  udm_auth_failed: 'The UDM refused the broker credentials.',
  udm_cert_changed: 'The UDM certificate does not match the pinned fingerprint, so the broker refused to talk to it.',
  write_failed: 'The UDM did not accept the quarantine object.',
  internal_error: 'The broker hit an unexpected internal error.',
  request_stale: 'The request waited too long or its caller went away before the write, so nothing was changed.',
  busy: 'The broker already has too many quarantine requests waiting, so try again shortly.',
});

export const ERROR_CODES = Object.freeze(Object.keys(ERROR_MESSAGES));

export class BrokerError extends Error {
  constructor(code, message) {
    const known = Object.hasOwn(ERROR_MESSAGES, code) ? code : 'internal_error';
    super(message ?? ERROR_MESSAGES[known]);
    this.name = 'BrokerError';
    this.code = known;
  }
}

export function errorResponse(code, message) {
  const err = new BrokerError(code, message);
  return { ok: false, error: { code: err.code, message: err.message } };
}

export function okResponse(data) {
  return { ok: true, data };
}
