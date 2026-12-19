// Object URLs are for display. Keep the same immutable bytes for copying and saving under the desktop CSP.
const files = new Map<string, Blob>();

export function createFileObjectUrl(file: Blob) {
  const url = URL.createObjectURL(file);
  files.set(url, file);
  return url;
}

export function fileBlobForUrl(url: string) {
  return files.get(url);
}

export function releaseFileObjectUrl(url: string) {
  files.delete(url);
  URL.revokeObjectURL(url);
}
