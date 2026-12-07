export class UserFacingError extends Error {
  readonly userFacing = true;
}

const secretKey = /authorization|token|secret|password|credential|api[-_]?key|signature/i;

export function environmentCredentials(env?: NodeJS.ProcessEnv): string[] {
  return [...Object.entries(process.env), ...Object.entries(env ?? {})]
    .flatMap(([name, value]) => value && secretKey.test(name) ? [value] : [])
    .sort((a, b) => b.length - a.length);
}

export function redact(text: string, env?: NodeJS.ProcessEnv): string {
  for (const credential of environmentCredentials(env)) text = text.replaceAll(credential, "[REDACTED]");
  return text
    .replace(/("[\w-]+"\s*:\s*)"((?:\\.|[^"\\])*)"/g, (field, key: string) =>
      secretKey.test(key) ? `${key}"[REDACTED]"` : field,
    )
    .replace(/\b(authorization\s*[:=]\s*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(
      /\b((?:[\w-]*(?:token|secret|password|credential|api[-_]?key|signature)[\w-]*|https?_proxy)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1 [REDACTED]");
}
