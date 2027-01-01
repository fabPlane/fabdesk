/**
 * Bound both the number and estimated UTF-16 size of cached highlighted snippets.
 * Streaming code changes can otherwise leave a new full HTML document in the cache
 * on every pause, for the lifetime of the renderer.
 */
export class HighlightCache {
  private readonly entries = new Map<string, string>();
  private bytes = 0;

  constructor(private readonly maxBytes = 8 * 1024 * 1024, private readonly maxEntries = 128) {}

  private weight(key: string, html: string) {
    return 2 * (key.length + html.length);
  }

  get(key: string) {
    const html = this.entries.get(key);
    if (html === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, html);
    return html;
  }

  set(key: string, html: string) {
    const old = this.entries.get(key);
    if (old !== undefined) {
      this.bytes -= this.weight(key, old);
      this.entries.delete(key);
    }
    const bytes = this.weight(key, html);
    if (bytes > this.maxBytes || this.maxEntries === 0) return;
    this.entries.set(key, html);
    this.bytes += bytes;
    while (this.bytes > this.maxBytes || this.entries.size > this.maxEntries) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.bytes -= this.weight(oldest[0], oldest[1]);
    }
  }
}
