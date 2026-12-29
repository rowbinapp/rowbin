// A release check with the same PDF engine used by native Mac readers.
// Neither the renderer nor the text extractor here uses Rowbin's PDFium.
import Foundation
import PDFKit

func fail(_ reason: String) -> Never {
    FileHandle.standardError.write(Data((reason + "\n").utf8))
    exit(1)
}

func pixels(_ page: PDFPage) -> Data {
    let frame = page.bounds(for: .cropBox)
    let width = Int(ceil(frame.width * 2))
    let height = Int(ceil(frame.height * 2))
    guard let context = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8,
        bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ), let raw = context.data else { fail("Cannot render verification fixture") }
    context.setFillColor(gray: 1, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.scaleBy(x: 2, y: 2)
    page.draw(with: .cropBox, to: context)
    context.flush()
    return Data(bytes: raw, count: height * context.bytesPerRow)
}

let args = CommandLine.arguments
guard args.count == 3,
      let original = PDFDocument(url: URL(fileURLWithPath: args[1])),
      let exported = PDFDocument(url: URL(fileURLWithPath: args[2])),
      original.pageCount == 5, exported.pageCount == original.pageCount
else { fail("Expected the five-page PDF verification fixture and its searchable copy") }

let phrases = [["Quarterly", "437"], ["Москва", "5842"], ["Digital heading", "Orange", "120"], ["9428"], []]
for i in 0..<original.pageCount {
    guard let before = original.page(at: i), let after = exported.page(at: i),
          before.bounds(for: .cropBox) == after.bounds(for: .cropBox),
          pixels(before) == pixels(after)
    else { fail("Searchable export changed the appearance of page \(i+1)") }
    let text = after.string ?? ""
    for phrase in phrases[i] where !text.contains(phrase) {
        fail("PDFKit did not find \(phrase) on page \(i+1)")
    }
    if phrases[i].isEmpty && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        fail("Unexpected text layer on a blank page")
    }
}
print("PDFKit verified 5 identical page renderings and searchable text.")
