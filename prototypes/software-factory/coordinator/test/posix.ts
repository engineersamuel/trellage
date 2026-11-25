/** A value's paths with `/` on every OS, so tests compare Unix-style literals; Windows joins paths with `\`. */
export const posix = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll("\\\\", "/"))
