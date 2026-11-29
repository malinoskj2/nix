export function hasText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function object(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new TypeError("Expected a JSON object");
  return value;
}

export function asciiJson(value: unknown, indent?: number): string {
  return JSON.stringify(value ?? null, null, indent).replaceAll(
    /[\u007f-\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
  return undefined;
}
function isJsonFactory(value: unknown): value is (input: string) => object {
  return typeof value === "function";
}

export function parseExactIntegers(input: string): unknown {
  return JSON.parse(input, (_key: string, value: unknown, context?: { source?: string }) => {
    const source = context?.source;
    if (
      typeof value === "number" &&
      !Number.isSafeInteger(value) &&
      source !== undefined &&
      /^-?\d+$/.test(source)
    ) {
      const raw: unknown = Reflect.get(JSON, "rawJSON");
      if (!isJsonFactory(raw)) throw new Error("This Node runtime cannot serialize exact JSON integers");
      return raw(source);
    }
    return value;
  });
}
