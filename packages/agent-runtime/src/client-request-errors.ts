/** Deterministic request-construction errors cannot be repaired by retrying. */
export const TYPE_ERR_PREFIX = /^TypeError:/i;

const JS_ERRORS = [TypeError, RangeError, ReferenceError, URIError, EvalError] as const;

/**
 * Covers errors flattened by provider SDKs into strings such as
 * `Connection error.: <message>`, while leaving real transport failures
 * (`fetch failed`, socket resets, DNS errors) to the network classifier.
 */
const DETERMINISTIC_JS_RUNTIME_MESSAGE_PATTERN =
  /^(?:Connection error\.:\s*)?(?:(?:Range|Reference|URI|Eval)Error:|(?:TypeError:\s*)?(?:[a-z_$][\w$]* is not defined$|invalid url(?::|$|\s)))|\b(?:is not (?:a (?:function|constructor)|iterable)|cannot (?:(?:read|set) propert(?:y|ies) of (?:undefined|null)|destructure property\b.{0,120}\b(?:undefined|null)|convert undefined or null to object|access ['"][^'"]+['"] before initialization)|assignment to constant variable|maximum call stack size exceeded|converting circular structure to json|do not know how to serialize a bigint|failed to parse url|ERR_INVALID_URL|invalid (?:(?:time|count) value|(?:array|string) length)|uri malformed)\b/i;

export function jsRuntimeErrorName(value: unknown): string | undefined {
  if (!(value instanceof Error)) return undefined;
  const ctor = JS_ERRORS.find((candidate) => value instanceof candidate);
  if (ctor) return ctor.name;
  return JS_ERRORS.some((candidate) => candidate.name === value.name)
    ? value.name
    : undefined;
}

export function isDeterministicJsRuntimeError(
  runtimeSource: unknown,
  message: string,
): boolean {
  const name = jsRuntimeErrorName(runtimeSource);
  return (
    (name !== undefined && name !== "TypeError") ||
    DETERMINISTIC_JS_RUNTIME_MESSAGE_PATTERN.test(message)
  );
}
