/** Only the renderer document may receive the main window's preload bridge. */
export function sameRendererPage(current: string, target: string): boolean {
  const page = (url: string) => url.split(/[?#]/, 1)[0];
  return !!current && page(current) === page(target);
}

export function externalWebLink(url: string): boolean {
  return /^https?:\/\//i.test(url);
}
