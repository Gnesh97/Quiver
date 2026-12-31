export function buildDynamicCsp(port: number, devOrigin?: string): string {
  const connectSources = [`'self'`, `http://127.0.0.1:${port}`, `ws://127.0.0.1:${port}`];
  const scriptSources = [`'self'`];
  if (devOrigin) {
    connectSources.push(devOrigin, devOrigin.replace(/^http/, "ws"));
    scriptSources.push(`'unsafe-inline'`);
  }
  return [
    "default-src 'self'",
    `script-src ${scriptSources.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    `connect-src ${connectSources.join(" ")}`,
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'"
  ].join("; ");
}
