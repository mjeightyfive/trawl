/** Width and height from an image's header bytes, for PNG, GIF, JPEG and WebP; null otherwise. */
export function imageSize(data: Buffer): { width: number; height: number } | null {
  if (data.length < 24) return null
  // PNG: the IHDR chunk follows the 8-byte signature.
  if (data.readUInt32BE(0) === 0x89504e47) {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
  }
  // GIF87a / GIF89a: logical screen size, little-endian.
  if (data.toString('ascii', 0, 3) === 'GIF') {
    return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) }
  }
  // WebP: RIFF....WEBP, then a VP8, VP8L or VP8X chunk.
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = data.toString('ascii', 12, 16)
    if (chunk === 'VP8X' && data.length >= 30) {
      return { width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 }
    }
    if (chunk === 'VP8L' && data.length >= 25) {
      const bits = data.readUInt32LE(21)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    if (chunk === 'VP8 ' && data.length >= 30) {
      return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
    }
    return null
  }
  // JPEG: walk the segments to the first start-of-frame marker.
  if (data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < data.length) {
      if (data[offset] !== 0xff) return null
      const marker = data[offset + 1] ?? 0
      const length = data.readUInt16BE(offset + 2)
      const isFrame =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isFrame)
        return { width: data.readUInt16BE(offset + 7), height: data.readUInt16BE(offset + 5) }
      offset += 2 + length
    }
  }
  return null
}
