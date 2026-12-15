/** Formats that can be opened natively as a browser document. */
export function supportsArtifactBrowserPreview(path: string): boolean {
  return /\.(html?|pdf|png|jpe?g|gif|webp|bmp|ico|svg|mp4|webm|mp3|wav|ogg|txt)$/i.test(path);
}

/** Documents that a click should hand directly to the desktop's associated app. */
export function supportsArtifactDefaultAppOpen(path: string): boolean {
  return /\.xmind$/i.test(path);
}
