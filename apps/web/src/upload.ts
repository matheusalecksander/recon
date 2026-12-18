// PUT to a presigned URL with XMLHttpRequest: fetch has no upload progress.
// The URL signs only the host (X-Amz-SignedHeaders=host), so the browser's own Content-Type is fine.
export function putFile(
  url: string,
  file: File,
  onProgress: (loaded: number, total: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.upload.onprogress = (e) =>
      e.lengthComputable && onProgress(e.loaded, e.total);
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`upload failed: ${xhr.status}`));
    xhr.onerror = () => reject(new Error('upload failed: network'));
    xhr.send(file);
  });
}
