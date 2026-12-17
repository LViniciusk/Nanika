export async function readMediaBlob(
  response: Response,
  expectedBytes: number,
  range?: { start: number; end: number; total?: number },
): Promise<Blob> {
  const length = response.headers.get('Content-Length');
  const contentRange = response.headers.get('Content-Range');
  const offsets = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange ?? '');
  if (
    response.status !== (range ? 206 : 200) ||
    (length !== null && Number(length) !== expectedBytes) ||
    (range &&
      contentRange !== null &&
      (!offsets ||
        Number(offsets[1]) !== range.start ||
        Number(offsets[2]) !== range.end ||
        (offsets[3] !== '*' &&
          (Number(offsets[3]) <= range.end ||
            (range.total !== undefined && Number(offsets[3]) !== range.total)))))
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw Object.assign(new Error(`Resposta de mídia inválida (HTTP ${response.status}).`), {
      status: response.status,
    });
  }

  if (length !== null && response.headers.get('Content-Encoding') === null) {
    const blob = await response.blob();
    if (blob.size !== expectedBytes) throw new Error('Resposta de mídia incompleta.');
    return blob;
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error('Resposta de mídia vazia.');
  try {
    const bytes = new Uint8Array(expectedBytes);
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.length - offset) {
        await reader.cancel().catch(() => undefined);
        throw new Error('A resposta excede o tamanho solicitado.');
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
    if (offset !== bytes.length) throw new Error('Resposta de mídia incompleta.');
    return new Blob([bytes], { type: response.headers.get('Content-Type') ?? '' });
  } finally {
    reader.releaseLock();
  }
}
