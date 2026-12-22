import Dispatch
import Foundation
import Vision

struct InputItem: Decodable {
    let asset_id: String
    let path: String
}

struct OutputItem: Encodable {
    let asset_id: String
    let ok: Bool
    let revision: Int?
    let dim: Int?
    let b64: String?
    let error: String?
}

func emitJSONLine(_ item: OutputItem, encoder: JSONEncoder, lock: NSLock) {
    guard let data = try? encoder.encode(item),
          var line = String(data: data, encoding: .utf8) else {
        return
    }
    line.append("\n")
    lock.lock()
    defer { lock.unlock() }
    if let outData = line.data(using: .utf8) {
        FileHandle.standardOutput.write(outData)
    }
}

func extractFeaturePrint(path: String) throws -> (revision: Int, dim: Int, b64: String) {
    let url = URL(fileURLWithPath: path)
    if !FileManager.default.fileExists(atPath: url.path) {
        throw NSError(
            domain: "vision_featureprint",
            code: 404,
            userInfo: [NSLocalizedDescriptionKey: "File not found: \(path)"]
        )
    }

    let req = VNGenerateImageFeaturePrintRequest()
    if #available(macOS 14.0, *) {
        req.revision = VNGenerateImageFeaturePrintRequestRevision2
    } else {
        req.revision = VNGenerateImageFeaturePrintRequestRevision1
    }

    let handler = VNImageRequestHandler(url: url, options: [:])
    try handler.perform([req])

    guard let obs = req.results?.first as? VNFeaturePrintObservation else {
        throw NSError(
            domain: "vision_featureprint",
            code: 500,
            userInfo: [NSLocalizedDescriptionKey: "No feature print observation returned"]
        )
    }

    guard obs.elementType == .float else {
        throw NSError(
            domain: "vision_featureprint",
            code: 501,
            userInfo: [NSLocalizedDescriptionKey: "Unsupported elementType: \(obs.elementType.rawValue)"]
        )
    }

    var floats = obs.data.withUnsafeBytes { rawBuf -> [Float] in
        let typed = rawBuf.bindMemory(to: Float.self)
        return Array(typed)
    }

    let dim = floats.count
    if dim <= 0 {
        throw NSError(
            domain: "vision_featureprint",
            code: 502,
            userInfo: [NSLocalizedDescriptionKey: "Empty feature print vector"]
        )
    }

    var sqSum: Float = 0.0
    for v in floats {
        sqSum += v * v
    }
    let norm = sqrt(sqSum)
    if norm > 1e-12 {
        let inv = 1.0 / norm
        for i in 0..<dim {
            floats[i] *= inv
        }
    }

    let outBytes = floats.withUnsafeBufferPointer { buf -> Data in
        let byteCount = buf.count * MemoryLayout<Float>.stride
        var d = Data(capacity: byteCount)
        for v in buf {
            var le = v.bitPattern.littleEndian
            withUnsafeBytes(of: &le) { d.append(contentsOf: $0) }
        }
        return d
    }

    return (revision: req.revision, dim: dim, b64: outBytes.base64EncodedString())
}

let stdinData = FileHandle.standardInput.readDataToEndOfFile()
guard let stdinText = String(data: stdinData, encoding: .utf8) else {
    exit(0)
}

let decoder = JSONDecoder()
let encoder = JSONEncoder()
var items: [InputItem] = []

for rawLine in stdinText.split(whereSeparator: \.isNewline) {
    let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    if let data = trimmed.data(using: .utf8),
       let item = try? decoder.decode(InputItem.self, from: data) {
        items.append(item)
    }
}

if items.isEmpty {
    exit(0)
}

let outLock = NSLock()
let semaphore = DispatchSemaphore(value: 6)
let group = DispatchGroup()
let queue = DispatchQueue.global(qos: .userInitiated)

for item in items {
    semaphore.wait()
    group.enter()
    queue.async {
        defer {
            semaphore.signal()
            group.leave()
        }
        autoreleasepool {
            do {
                let res = try extractFeaturePrint(path: item.path)
                emitJSONLine(
                    OutputItem(
                        asset_id: item.asset_id,
                        ok: true,
                        revision: res.revision,
                        dim: res.dim,
                        b64: res.b64,
                        error: nil
                    ),
                    encoder: encoder,
                    lock: outLock
                )
            } catch {
                emitJSONLine(
                    OutputItem(
                        asset_id: item.asset_id,
                        ok: false,
                        revision: nil,
                        dim: nil,
                        b64: nil,
                        error: error.localizedDescription
                    ),
                    encoder: encoder,
                    lock: outLock
                )
            }
        }
    }
}

group.wait()
fflush(stdout)
