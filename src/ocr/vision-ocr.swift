// Reads text from images with Apple's Vision framework, on the device.
// Usage: vision-ocr <image>... — prints one JSON line per image:
// {"path", "width", "height", "lines": [{"text", "confidence", "box": [x, y, w, h]}]}
// Boxes are fractions of the image, measured from its top-left corner.

import Foundation
import ImageIO
import Vision

func emit(_ object: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: object),
    let line = String(data: data, encoding: .utf8)
  {
    print(line)
  }
}

for path in CommandLine.arguments.dropFirst() {
  let url = URL(fileURLWithPath: path)
  guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
  else {
    emit(["path": path, "error": "unreadable image"])
    continue
  }

  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.usesLanguageCorrection = true
  request.automaticallyDetectsLanguage = true

  do {
    try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
  } catch {
    emit(["path": path, "error": error.localizedDescription])
    continue
  }

  let lines: [[String: Any]] = (request.results ?? []).compactMap { observation in
    guard let best = observation.topCandidates(1).first else { return nil }
    let box = observation.boundingBox
    return [
      "text": best.string,
      "confidence": Double(best.confidence),
      "box": [box.minX, 1 - box.maxY, box.width, box.height].map { Double($0) },
    ]
  }
  emit(["path": path, "width": image.width, "height": image.height, "lines": lines])
}
