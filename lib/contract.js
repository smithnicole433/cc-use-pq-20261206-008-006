export class RelayError extends Error {
  constructor(status, code, detail = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export function ensure(condition, status, code, detail) {
  if (!condition) throw new RelayError(status, code, detail);
}

export function fields(value, required, optional = []) {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value),
    422, 'EXPECTED_OBJECT');
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    ensure(allowed.has(key), 422, 'UNKNOWN_FIELD', { field: key });
  }
  for (const key of required) {
    ensure(Object.hasOwn(value, key), 422, 'MISSING_FIELD', { field: key });
  }
  return value;
}

export function id(value, field = 'id') {
  ensure(typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(value),
    422, 'INVALID_ID', { field });
  return value;
}

export function hex(value, field = 'digest') {
  ensure(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value),
    422, 'INVALID_DIGEST', { field });
  return value;
}

export function text(value, field, max = 240) {
  ensure(typeof value === 'string' && value.length > 0 && value.length <= max &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value),
    422, 'INVALID_TEXT', { field });
  return value;
}

export function number(value, field, min = 0, max = Number.MAX_SAFE_INTEGER) {
  ensure(Number.isSafeInteger(value) && value >= min && value <= max,
    422, 'INVALID_INTEGER', { field, min, max });
  return value;
}

export function list(value, field, min, max) {
  ensure(Array.isArray(value) && value.length >= min && value.length <= max,
    422, 'INVALID_LIST', { field, min, max });
  return value;
}

export function oneOf(value, values, field) {
  ensure(values.includes(value), 422, 'INVALID_CHOICE', { field, values });
  return value;
}

export function urlInteger(value, field) {
  ensure(typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value),
    422, 'INVALID_INTEGER', { field });
  return number(Number(value), field);
}

export function unique(values, field) {
  ensure(new Set(values).size === values.length, 422, 'DUPLICATE_VALUE', { field });
  return values;
}

export function found(value, code) {
  ensure(value !== undefined, 404, code);
  return value;
}
